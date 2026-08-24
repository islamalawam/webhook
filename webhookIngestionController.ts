import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import Lead from "../models/Lead.ts";
import Tenant from "../models/Tenant.ts";
import ApiResponse from "../utils/apiResponse.ts";
import { normalizePhoneNumber, cleanRawPhone } from "../utils/phoneNormalizer.ts";
import { findTenantDuplicateLead } from "../services/leadDedupService.ts";
import { calculateLeadScoreAndTemperature } from "../services/matchingService.ts";
import sseService from "../services/sseService.ts";

/**
 * Generate a cryptographically secure random agency API Key
 */
export function generateAgencyApiKey(): string {
  return `ag_sec_${crypto.randomBytes(24).toString("hex")}`;
}

/**
 * 1. Meta Webhook Verification Endpoint
 * GET /api/webhooks/meta
 * Validates hub.mode === 'subscribe' and hub.verify_token matches META_VERIFY_TOKEN
 */
export async function verifyMetaWebhook(req: Request, res: Response): Promise<void> {
  const query = req.query as any;
  const mode = query["hub.mode"] || query.hub?.mode || query.mode;
  const token = query["hub.verify_token"] || query.hub?.verify_token || query.verify_token;
  const challenge = query["hub.challenge"] || query.hub?.challenge || query.challenge;

  const expectedToken = (process.env.META_VERIFY_TOKEN || "estatavision_meta_verify_token_2026").trim();

  // If accessed directly without params in browser
  if (!mode && !token && !challenge) {
    res.status(200).type("text/plain").send("EstateVision Meta Webhook Endpoint is active and ready.");
    return;
  }

  if (mode === "subscribe" && (token === expectedToken || String(token).trim() === expectedToken)) {
    console.log("[Meta Webhook] Global webhook subscription verified successfully.");
    res.status(200).type("text/plain").send(String(challenge || ""));
    return;
  }

  // Also check if token matches any tenant's configured webhook API key or meta secret
  if (mode === "subscribe" && token) {
    const cleanToken = String(token).trim();
    const matchingTenant = await Tenant.findOne({
      $or: [
        { "leadIngestionSettings.webhookApiKey": cleanToken },
        { "leadIngestionSettings.metaAppSecret": cleanToken },
      ],
    } as any);
    if (matchingTenant) {
      console.log(`[Meta Webhook] Tenant ${matchingTenant.name} webhook subscription verified successfully.`);
      res.status(200).type("text/plain").send(String(challenge || ""));
      return;
    }
  }

  console.warn(`[Meta Webhook] Verification failed. Mode: ${mode}, Token provided: ${token}`);
  res.status(403).type("text/plain").send("Forbidden");
}

/**
 * 2. Meta LeadGen Real-Time Event Ingestion
 * POST /api/webhooks/meta
 * Receives Meta leadgen change triggers, responds immediately with 200 EVENT_RECEIVED,
 * and asynchronously queries Meta Graph API v21.0 to extract real lead fields (English & Arabic).
 */

interface ParsedMetaFields {
  customerName: string;
  phoneNumber: string;
  email?: string;
  budget?: number;
  projectName?: string;
  propertyType?: string;
  preferredLocation?: string;
  purchasePurpose?: "Investment" | "End User (Own Residence)";
  purpose?: "Living" | "Investment" | "Vacation" | "";
  paymentPreference?: "Cash" | "Installments" | "Balloon Payment" | "Flexible";
  buyingTimeline?: "Immediately" | "Within 1 Month" | "Within 3 Months" | "Within 6 Months" | "Within 1 Year" | "Just Exploring";
  financialReadiness?: "Yes" | "Partially" | "Not Yet";
  downPayment?: number;
  maxMonthlyInstallment?: number;
  preferredAmenities?: string[];
  rawQuestionsAndAnswers: Array<{ question: string; answer: string }>;
  customFormFields: Record<string, string>;
}

/**
 * Helper to extract number from string (e.g., "5M", "3,500,000", "5 ملايين")
 */
function parseNumericValue(val: any): number | undefined {
  if (typeof val === "number" && !isNaN(val)) return val;
  if (!val) return undefined;
  const str = String(val).trim();

  // Check for millions notation (e.g. 5M, 2.5m, 5 مليون)
  const millionMatch = str.match(/([\d.]+)\s*(?:m|million|م|مليون|ملايين)/i);
  if (millionMatch) {
    const num = parseFloat(millionMatch[1]);
    if (!isNaN(num)) return Math.round(num * 1000000);
  }

  // Extract all continuous digits
  const cleanDigits = str.replace(/[^\d.]/g, "");
  const parsed = parseFloat(cleanDigits);
  return !isNaN(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Normalizes field keys by converting to lowercase, trimming, and replacing spaces/hyphens with underscores.
 */
function normalizeKey(key: string): string {
  return String(key || "")
    .toLowerCase()
    .trim()
    .replace(/[\s\-_]+/g, "_");
}

/**
 * Comprehensive parser for Meta Lead Form questions and field_data
 * Supports standard Meta key names as well as custom English and Arabic question labels.
 */
export function parseMetaLeadFields(
  fieldData: Array<{ name?: string; values?: any }>,
  defaults: { customerName?: string; phoneNumber?: string; email?: string } = {}
): ParsedMetaFields {
  let firstName = "";
  let lastName = "";
  let customerName = defaults.customerName || "";
  let phoneNumber = defaults.phoneNumber || "";
  let email = defaults.email || "";
  let budget: number | undefined;
  let projectName: string | undefined;
  let propertyType: string | undefined;
  let preferredLocation: string | undefined;
  let purchasePurpose: "Investment" | "End User (Own Residence)" | undefined;
  let purpose: "Living" | "Investment" | "Vacation" | "" = "";
  let paymentPreference: "Cash" | "Installments" | "Balloon Payment" | "Flexible" | undefined;
  let buyingTimeline: "Immediately" | "Within 1 Month" | "Within 3 Months" | "Within 6 Months" | "Within 1 Year" | "Just Exploring" | undefined;
  let financialReadiness: "Yes" | "Partially" | "Not Yet" | undefined;
  let downPayment: number | undefined;
  let maxMonthlyInstallment: number | undefined;
  const preferredAmenities: string[] = [];
  const rawQuestionsAndAnswers: Array<{ question: string; answer: string }> = [];
  const customFormFields: Record<string, string> = {};

  for (const item of fieldData) {
    const rawName = item.name || "";
    const rawVal = Array.isArray(item.values) ? item.values.join(", ") : String(item.values || "");
    const trimmedVal = rawVal.trim();
    if (!rawName && !trimmedVal) continue;

    rawQuestionsAndAnswers.push({ question: rawName, answer: trimmedVal });
    customFormFields[rawName] = trimmedVal;

    const key = normalizeKey(rawName);
    const lowerVal = trimmedVal.toLowerCase();

    // 1. First / Last / Full Name
    if (key.includes("first_name") || key.includes("الاسم_الاول") || key.includes("الاسم_الأول")) {
      firstName = trimmedVal;
    } else if (key.includes("last_name") || key.includes("الاسم_الاخير") || key.includes("الاسم_الأخير") || key.includes("اسم_العائلة")) {
      lastName = trimmedVal;
    } else if (
      key.includes("full_name") ||
      key === "name" ||
      key.includes("customer_name") ||
      key.includes("client_name") ||
      key.includes("contact_name") ||
      key.includes("الاسم") ||
      key.includes("اسم_العميل") ||
      key.includes("اسمك")
    ) {
      if (trimmedVal && !customerName) customerName = trimmedVal;
    }

    // 2. Phone / WhatsApp / Mobile
    else if (
      key.includes("phone") ||
      key.includes("mobile") ||
      key.includes("whatsapp") ||
      key.includes("tel") ||
      key.includes("contact_number") ||
      key.includes("هاتف") ||
      key.includes("موبايل") ||
      key.includes("جوال") ||
      key.includes("واتساب") ||
      key.includes("تليفون")
    ) {
      if (trimmedVal && !phoneNumber) phoneNumber = trimmedVal;
    }

    // 3. Email
    else if (
      key.includes("email") ||
      key.includes("mail") ||
      key.includes("بريد") ||
      key.includes("ايميل") ||
      key.includes("إيميل")
    ) {
      if (trimmedVal && !email) email = trimmedVal;
    }

    // 4. Budget / Price Range
    else if (
      key.includes("budget") ||
      key.includes("price") ||
      key.includes("ميزانية") ||
      key.includes("نطاق_سعري") ||
      key.includes("النطاق_السعري") ||
      key.includes("سعر") ||
      key.includes("القدرة_الشرائية")
    ) {
      const parsedBudget = parseNumericValue(trimmedVal);
      if (parsedBudget) budget = parsedBudget;
    }

    // 5. Down Payment
    else if (
      key.includes("down_payment") ||
      key.includes("downpayment") ||
      key.includes("مقدم") ||
      key.includes("الدفعة_الاولى") ||
      key.includes("الدفعة_الأولى")
    ) {
      const parsedDown = parseNumericValue(trimmedVal);
      if (parsedDown) downPayment = parsedDown;
    }

    // 6. Monthly Installment
    else if (
      key.includes("monthly_installment") ||
      key.includes("installment") ||
      key.includes("قسط") ||
      key.includes("القسط_الشهري")
    ) {
      const parsedInst = parseNumericValue(trimmedVal);
      if (parsedInst) maxMonthlyInstallment = parsedInst;
    }

    // 7. Project Name / Compound
    else if (
      key.includes("project") ||
      key.includes("compound") ||
      key.includes("مشروع") ||
      key.includes("كمبوند") ||
      key.includes("اسم_المشروع") ||
      key.includes("اسم_الكمبوند")
    ) {
      if (trimmedVal) projectName = trimmedVal;
    }

    // 8. Unit / Property Type
    else if (
      key.includes("unit_type") ||
      key.includes("property_type") ||
      key.includes("type_of_unit") ||
      key.includes("نوع_الوحدة") ||
      key.includes("نوع_العقار") ||
      key.includes("الوحدة_المطلوبة")
    ) {
      if (trimmedVal) propertyType = trimmedVal;
    }

    // 9. Location / Destination
    else if (
      key.includes("location") ||
      key.includes("destination") ||
      key.includes("area") ||
      key.includes("city") ||
      key.includes("منطقة") ||
      key.includes("موقع") ||
      key.includes("مدينة") ||
      key.includes("وجهة")
    ) {
      if (trimmedVal) preferredLocation = trimmedVal;
    }

    // 10. Purchase Purpose (Investment vs. End User)
    else if (
      key.includes("purpose") ||
      key.includes("reason") ||
      key.includes("غرض") ||
      key.includes("هدف") ||
      key.includes("سكن_أم_استثمار")
    ) {
      if (/invest|استثمار|عائد|تأجير|تجاري|ايجار|إيجار/i.test(lowerVal)) {
        purchasePurpose = "Investment";
        purpose = "Investment";
      } else if (/liv|resid|home|سكن|إقامة|عائلي|اول|أول/i.test(lowerVal)) {
        purchasePurpose = "End User (Own Residence)";
        purpose = "Living";
      } else if (/vacat|شاليه|مصيف|ساحل|اجازة|إجازة/i.test(lowerVal)) {
        purchasePurpose = "Investment";
        purpose = "Vacation";
      }
    }

    // 11. Payment Preference (Cash vs. Installments)
    else if (
      key.includes("payment") ||
      key.includes("سداد") ||
      key.includes("دفع") ||
      key.includes("طريقة_السداد")
    ) {
      if (/cash|كاش|نقدي|فوري/i.test(lowerVal)) {
        paymentPreference = "Cash";
      } else if (/install|تقسيط|أقساط|قسط/i.test(lowerVal)) {
        paymentPreference = "Installments";
      } else if (/balloon|دفعة/i.test(lowerVal)) {
        paymentPreference = "Balloon Payment";
      } else {
        paymentPreference = "Flexible";
      }
    }

    // 12. Buying Timeline
    else if (
      key.includes("timeline") ||
      key.includes("timeframe") ||
      key.includes("موعد") ||
      key.includes("توقيت") ||
      key.includes("متى")
    ) {
      if (/immediat|now|فوري|الآن|فوراً|خلال_ايام|خلال_أيام/i.test(lowerVal)) {
        buyingTimeline = "Immediately";
      } else if (/1.?month|شهر|خلال_شهر/i.test(lowerVal)) {
        buyingTimeline = "Within 1 Month";
      } else if (/3.?month|3.?أشهر|3.?اشهر/i.test(lowerVal)) {
        buyingTimeline = "Within 3 Months";
      } else if (/6.?month|6.?أشهر|6.?اشهر/i.test(lowerVal)) {
        buyingTimeline = "Within 6 Months";
      } else if (/year|سنة|عام/i.test(lowerVal)) {
        buyingTimeline = "Within 1 Year";
      } else if (/explor|استكشاف|معرفة|مقارنة/i.test(lowerVal)) {
        buyingTimeline = "Just Exploring";
      }
    }

    // 13. Financial Readiness
    else if (
      key.includes("readiness") ||
      key.includes("جاهزية") ||
      key.includes("سيولة") ||
      key.includes("هل_المبلغ_جاهز")
    ) {
      if (/yes|نعم|جاهز/i.test(lowerVal)) {
        financialReadiness = "Yes";
      } else if (/part|جزئي|جزئياً|حد_ما/i.test(lowerVal)) {
        financialReadiness = "Partially";
      } else {
        financialReadiness = "Not Yet";
      }
    }

    // 14. Amenities
    else if (key.includes("amenities") || key.includes("facilities") || key.includes("مميزات") || key.includes("خدمات")) {
      const parts = trimmedVal.split(/[,،|\n]+/).map((s) => s.trim()).filter(Boolean);
      preferredAmenities.push(...parts);
    }
  }

  // Combine first and last name if full name was not populated
  if (!customerName && (firstName || lastName)) {
    customerName = `${firstName} ${lastName}`.trim();
  }

  // BULLETPROOF CATCH-ALL EXTRACTIONS:
  // 1. If customerName is still empty or default placeholder, take the value of the first textual field
  if (!customerName || customerName === "Meta Lead") {
    for (const item of fieldData) {
      const val = (Array.isArray(item.values) ? item.values.join(", ") : String(item.values || "")).trim();
      // If the value is a readable text string (not a pure number or email), use it
      if (val && !/^[0-9+() -]{6,}$/.test(val) && !val.includes("@") && val.length < 60) {
        customerName = val;
        break;
      }
    }
  }

  // 2. If phoneNumber is still empty, search all fields whose value matches phone number regex /[0-9+]{8,15}/
  if (!phoneNumber) {
    for (const item of fieldData) {
      const val = (Array.isArray(item.values) ? item.values.join(", ") : String(item.values || "")).trim();
      const phoneMatch = val.match(/[0-9+]{8,15}/);
      if (phoneMatch) {
        phoneNumber = phoneMatch[0];
        break;
      }
    }
  }

  return {
    customerName: customerName || "Meta Lead",
    phoneNumber,
    email: email || undefined,
    budget,
    projectName,
    propertyType,
    preferredLocation,
    purchasePurpose: purchasePurpose || "End User (Own Residence)",
    purpose: purpose || "",
    paymentPreference: paymentPreference || "Flexible",
    buyingTimeline: buyingTimeline || "Within 1 Month",
    financialReadiness: financialReadiness || "Yes",
    downPayment,
    maxMonthlyInstallment,
    preferredAmenities: preferredAmenities.length > 0 ? preferredAmenities : undefined,
    rawQuestionsAndAnswers,
    customFormFields,
  };
}

/**
 * Asynchronously processes a single Meta leadgen webhook entry
 */
async function processMetaLeadgenEntry(entry: any, rawBody: any): Promise<void> {
  try {
    const pageId = String(entry.id || "").trim();
    const changes = entry.changes || [];
    console.log(`[Meta Webhook] Processing leadgen entry for page ID: "${pageId}", changes count: ${changes.length}`);

    if (!pageId) {
      console.warn("[Meta Webhook] Received webhook entry without an entry.id (Page ID). Cannot determine target company.");
      return;
    }

    // 1. Strict Tenant Resolution by configured Meta Page ID (No automatic fallback to unrelated tenants)
    const tenant: any = await Tenant.findOne({
      "leadIngestionSettings.metaPageId": pageId,
    });

    const isMatched = Boolean(tenant);
    const routingStatus = isMatched ? "assigned" : "unmatched_page";
    const unmatchedReason = isMatched ? undefined : "NO_TENANT_FOR_META_PAGE";
    const tenantId = isMatched ? tenant._id : undefined;
    const assignedTenantName = isMatched ? tenant.name : undefined;

    if (isMatched) {
      console.log(`[Meta Webhook] SUCCESSFUL_MAPPING: Page ID "${pageId}" -> Tenant "${tenant.name}" (${tenant._id})`);
    } else {
      console.warn(
        `[Meta Webhook] UNKNOWN_META_PAGE_ID: Webhook received for Meta Page ID "${pageId}". No EstateVision tenant has this Page ID configured in leadIngestionSettings.metaPageId. Storing lead with routingStatus='unmatched_page' for Super Admin inspection.`
      );
    }

    // 2. Resolve Graph API Page Access Token
    const pageAccessToken =
      tenant?.leadIngestionSettings?.metaPageAccessToken ||
      process.env.META_PAGE_ACCESS_TOKEN ||
      process.env.FB_PAGE_ACCESS_TOKEN ||
      process.env.META_USER_ACCESS_TOKEN ||
      process.env.META_ACCESS_TOKEN;

    for (const change of changes) {
      if (change.field !== "leadgen") continue;

      const leadgenVal = change.value || {};
      const leadgenId = String(leadgenVal.leadgen_id || "");
      const formId = String(leadgenVal.form_id || "");
      const adId = String(leadgenVal.ad_id || "");
      const adsetId = String(leadgenVal.adset_id || "");
      const campaignId = String(leadgenVal.campaign_id || "");
      const rawCreatedTime = leadgenVal.created_time;
      const parsedDate = rawCreatedTime
        ? (typeof rawCreatedTime === "number" ? new Date(rawCreatedTime * 1000) : new Date(rawCreatedTime))
        : new Date();
      const createdTime = isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

      let formName = "Meta LeadGen Form";
      let campaignName = campaignId ? `Campaign ${campaignId}` : "Meta LeadGen";
      let adName = adId ? `Ad ${adId}` : undefined;
      let adSetName = adsetId ? `AdSet ${adsetId}` : undefined;
      let fieldData: Array<{ name: string; values: any }> = [];

      // 3. If field_data was passed directly in the payload, pre-load it
      if (Array.isArray(leadgenVal.field_data) && leadgenVal.field_data.length > 0) {
        fieldData = leadgenVal.field_data;
      }

      // 4. Query Meta Graph API v21.0 if access token and real leadgen ID exist (with strict 3s timeout)
      const isTestDummyId = leadgenId === "444444444444" || leadgenId === "test_lead_88991122";

      if (leadgenId && pageAccessToken && !isTestDummyId) {
        try {
          const graphUrl = `https://graph.facebook.com/v21.0/${leadgenId}?access_token=${encodeURIComponent(pageAccessToken)}`;
          const graphRes = await fetch(graphUrl, {
            signal: AbortSignal.timeout(3000),
          });

          if (graphRes.ok) {
            const leadData: any = await graphRes.json();
            console.log("[Meta Webhook] Meta Graph API Response:", JSON.stringify(leadData, null, 2));

            if (Array.isArray(leadData.field_data) && leadData.field_data.length > 0) {
              fieldData = leadData.field_data;
            }
            if (leadData.ad_id) adName = `Ad ${leadData.ad_id}`;
            if (leadData.form_id) formName = `Form ${leadData.form_id}`;
            if (leadData.ad_name) adName = leadData.ad_name;
            if (leadData.campaign_name) campaignName = leadData.campaign_name;
            if (leadData.adset_name) adSetName = leadData.adset_name;
          } else {
            const errData = await graphRes.json().catch(() => ({}));
            console.warn(`[Meta Webhook] Graph API returned ${graphRes.status} for lead ${leadgenId}:`, errData);
          }
        } catch (graphErr) {
          console.error(`[Meta Webhook] Error querying Graph API for lead ${leadgenId}:`, graphErr);
        }

        // Also query form name if formId is present
        if (formId && pageAccessToken) {
          try {
            const formUrl = `https://graph.facebook.com/v21.0/${formId}?fields=name&access_token=${encodeURIComponent(pageAccessToken)}`;
            const formRes = await fetch(formUrl, {
              signal: AbortSignal.timeout(3000),
            });
            if (formRes.ok) {
              const formData: any = await formRes.json();
              if (formData.name) formName = formData.name;
            }
          } catch {
            // Ignore optional form name fetch errors
          }
        }
      }

      // 5. Handle Meta Test Tool Dummy Leads gracefully (e.g. 444444444444)
      if (isTestDummyId && fieldData.length === 0) {
        fieldData = [
          { name: "full_name", values: ["Meta Test Lead (Developer Preview)"] },
          { name: "phone_number", values: ["+201000000000"] },
          { name: "email", values: ["testlead@meta-preview.com"] },
          { name: "budget", values: ["3500000"] },
          { name: "purpose", values: ["Investment"] },
        ];
        formName = "Meta Testing Tool Preview";
      }

      // 6. Extract and normalize all questions and answers
      const parsed = parseMetaLeadFields(fieldData, {
        customerName: isTestDummyId ? "Meta Test Lead" : "Meta Lead",
        phoneNumber: leadgenId ? `+2010${leadgenId.slice(-8)}` : "",
      });

      // 7. Format notes and AI Summary from raw Q&A and customFormFields map
      let notes = `=== Meta LeadGen Ingestion ===\nForm: ${formName} (ID: ${formId || "N/A"})\nLead ID: ${leadgenId || "N/A"}\nPage ID: ${pageId}\nCampaign: ${campaignName}\n`;
      if (parsed.rawQuestionsAndAnswers.length > 0) {
        notes += `\nForm Responses:\n` + parsed.rawQuestionsAndAnswers.map((qa) => `• ${qa.question}: ${qa.answer}`).join("\n");
      }

      const rawPhone = parsed.phoneNumber || (leadgenId ? `+2010${leadgenId.slice(-8)}` : "+201000000000");
      const normPhone = normalizePhoneNumber(rawPhone);
      const cleanPhone = normPhone.formatted || cleanRawPhone(rawPhone) || "+201000000000";

      // 8. Handle matched Tenant vs Unmatched Page
      if (isMatched && tenant) {
        // Deduplication Check inside Tenant
        const dedup = await findTenantDuplicateLead(cleanPhone, tenant._id);

        // Score and Temperature Calculation
        const scores = calculateLeadScoreAndTemperature({
          budget: parsed.budget || 0,
          financialReadiness: parsed.financialReadiness,
          buyingTimeline: parsed.buyingTimeline,
          phoneNumber: cleanPhone,
          hasContactRequest: true,
        } as any);

        // Save Lead to MongoDB in the Staging Holding Pool of the tenant
        const newLead = await Lead.create({
          tenantId: tenant._id,
          assignedTenantName: tenant.name,
          customerName: parsed.customerName.trim() || "Meta Lead",
          phoneNumber: cleanPhone,
          email: parsed.email ? parsed.email.trim() : undefined,
          projectName: parsed.projectName || undefined,
          propertyType: parsed.propertyType || undefined,
          preferredLocation: parsed.preferredLocation || undefined,
          budget: parsed.budget || undefined,
          purpose: parsed.purpose || undefined,
          purchasePurpose: parsed.purchasePurpose || "End User (Own Residence)",
          paymentPreference: parsed.paymentPreference || "Flexible",
          buyingTimeline: parsed.buyingTimeline || "Within 1 Month",
          financialReadiness: parsed.financialReadiness || "Yes",
          downPayment: parsed.downPayment,
          maxMonthlyInstallment: parsed.maxMonthlyInstallment,
          preferredAmenities: parsed.preferredAmenities || [],
          status: "unassigned_pool", // Staging Holding Pool
          ingestionChannel: "meta_webhook",
          routingStatus: "assigned",
          metaPageId: pageId,
          metaPageName: tenant.leadIngestionSettings?.metaPageName || undefined,
          source: "Meta Ads (Facebook/Instagram)",
          campaignName: campaignName || "Meta LeadGen",
          adSetName,
          adName,
          formName: formName || "Meta LeadGen Form",
          metaLeadId: String(leadgenId || ""),
          rawPayload: rawBody,
          notes,
          leadScore: scores?.leadScore || 50,
          leadTemperature: scores?.leadTemperature || "Warm",
          aiSalesSummary: {
            summary: `Meta LeadGen submission from form "${formName}". Interested in ${parsed.projectName || parsed.propertyType || "properties"}${parsed.budget ? ` with budget ${parsed.budget.toLocaleString()} EGP` : ""}. Purpose: ${parsed.purchasePurpose}, Payment: ${parsed.paymentPreference}, Timeline: ${parsed.buyingTimeline}.`,
            risks: dedup?.isDuplicate ? ["Lead is flagged as duplicate of an existing record in the database."] : [],
            generatedAt: new Date(),
          },
          duplicateFlag: {
            isDuplicate: Boolean(dedup?.isDuplicate),
            originalLeadId: dedup?.existingLead?._id,
            originalLeadAssignedTo: dedup?.assignedAgentName,
            originalLeadStatus: dedup?.leadStatus,
            matchedPhone: dedup?.matchedPhone,
            detectionDate: dedup?.isDuplicate ? new Date() : undefined,
          },
          createdAt: createdTime,
        });

        console.log(`[Meta Webhook] Successfully ingested lead: "${newLead.customerName}" (${newLead.phoneNumber}) ID: ${newLead._id} for tenant: "${tenant.name}"`);

        // Broadcast Real-time SSE Notification to Tenant Admins
        try {
          sseService.broadcastToTenant(tenant._id, "LEAD_INGESTED", {
            type: "LEAD_INGESTED",
            title: "New Meta Lead Ingested",
            message: `Lead ${newLead.customerName} ingested into Campaign Holding Pool.`,
            data: {
              leadId: newLead._id,
              customerName: newLead.customerName,
              phoneNumber: newLead.phoneNumber,
              projectName: newLead.projectName,
              budget: newLead.budget,
              channel: "meta_webhook",
              isDuplicate: newLead.duplicateFlag?.isDuplicate,
            },
          });
        } catch (sseErr) {
          console.warn("[Meta Webhook] SSE broadcast non-fatal error:", sseErr);
        }

        // Also broadcast to Super Admin for global visibility
        try {
          sseService.broadcastToRole("SuperAdmin", "GLOBAL_META_LEAD_RECEIVED", {
            type: "GLOBAL_META_LEAD_RECEIVED",
            title: "Incoming Meta Lead (Assigned)",
            message: `Lead "${newLead.customerName}" routed to ${tenant.name}`,
            tenantId: tenant._id,
            data: {
              leadId: newLead._id,
              routingStatus: "assigned",
              tenantId: tenant._id,
              tenantName: tenant.name,
              metaPageId: pageId,
              customerName: newLead.customerName,
              phoneNumber: newLead.phoneNumber,
            },
            createdAt: new Date().toISOString(),
          });
        } catch (superSseErr) {
          console.warn("[Meta Webhook] Super Admin SSE notification notice:", superSseErr);
        }
      } else {
        // UNMATCHED PAGE ID: No tenant configured for this Page ID
        // DO NOT assign to any agency! Create unassigned lead record with routingStatus: 'unmatched_page'
        const unmatchedNotes =
          notes +
          `\n[ROUTING ERROR: UNMATCHED PAGE]\nNo EstateVision company/tenant has configured Meta Page ID: "${pageId}".\nSuper Admin can assign this lead to the correct company from the Super Admin Meta Leads Monitor.`;

        const unmatchedLead = await Lead.create({
          tenantId: undefined,
          assignedTenantName: undefined,
          customerName: parsed.customerName.trim() || "Meta Lead (Unmatched)",
          phoneNumber: cleanPhone,
          email: parsed.email ? parsed.email.trim() : undefined,
          projectName: parsed.projectName || undefined,
          propertyType: parsed.propertyType || undefined,
          preferredLocation: parsed.preferredLocation || undefined,
          budget: parsed.budget || undefined,
          purpose: parsed.purpose || undefined,
          purchasePurpose: parsed.purchasePurpose || "End User (Own Residence)",
          paymentPreference: parsed.paymentPreference || "Flexible",
          buyingTimeline: parsed.buyingTimeline || "Within 1 Month",
          financialReadiness: parsed.financialReadiness || "Yes",
          status: "unassigned_pool",
          ingestionChannel: "meta_webhook",
          routingStatus: "unmatched_page",
          unmatchedReason: "NO_TENANT_FOR_META_PAGE",
          metaPageId: pageId,
          metaPageName: undefined,
          source: "Meta Ads (Unmatched Page)",
          campaignName: campaignName || "Meta LeadGen",
          adSetName,
          adName,
          formName: formName || "Meta LeadGen Form",
          metaLeadId: String(leadgenId || ""),
          rawPayload: rawBody,
          notes: unmatchedNotes,
          leadScore: 30,
          leadTemperature: "Cold",
          createdAt: createdTime,
        });

        console.log(
          `[Meta Webhook] Ingested UNMATCHED lead: "${unmatchedLead.customerName}" (${unmatchedLead.phoneNumber}) ID: ${unmatchedLead._id} for unknown Page ID: "${pageId}"`
        );

        // Broadcast to Super Admin only
        try {
          sseService.broadcastToRole("SuperAdmin", "GLOBAL_META_LEAD_RECEIVED", {
            type: "GLOBAL_META_LEAD_RECEIVED",
            title: "Unmatched Meta Lead Received",
            message: `Lead from unknown Page ID ${pageId} requires routing`,
            data: {
              leadId: unmatchedLead._id,
              routingStatus: "unmatched_page",
              unmatchedReason: "NO_TENANT_FOR_META_PAGE",
              metaPageId: pageId,
              customerName: unmatchedLead.customerName,
              phoneNumber: unmatchedLead.phoneNumber,
            },
            createdAt: new Date().toISOString(),
          });
        } catch (superSseErr) {
          console.warn("[Meta Webhook] Super Admin SSE notification notice:", superSseErr);
        }
      }
    }
  } catch (error) {
    console.error("Meta Ingestion Error:", error);
  }
}

export async function handleMetaWebhook(req: Request, res: Response): Promise<void> {
  console.log("Meta Webhook Received:", JSON.stringify(req.body, null, 2));
  const body = req.body;

  if (!body || body.object !== "page" || !Array.isArray(body.entry)) {
    // Acknowledge non-page or empty ping requests immediately
    res.status(200).type("text/plain").send("EVENT_RECEIVED");
    return;
  }

  try {
    // CRITICAL FOR GOOGLE CLOUD RUN:
    // Process the webhook entries synchronously within the active HTTP request cycle.
    // In Cloud Run, returning res.send() before DB execution completes causes the hypervisor
    // to throttle the CPU to 0% ("CPU Freeze"), killing or freezing all un-awaited background work.
    for (const entry of body.entry) {
      await processMetaLeadgenEntry(entry, body);
    }
  } catch (error) {
    console.error("Meta Ingestion Error:", error);
  } finally {
    // Acknowledge with 200 EVENT_RECEIVED to Meta Developer Console
    res.status(200).type("text/plain").send("EVENT_RECEIVED");
  }
}

/**
 * 3. Generic Ingestion Endpoint for Landing Pages, Google Ads, or Custom Webhooks
 * POST /api/webhooks/leads/ingest
 * Protected via x-agency-key header or query param ?apiKey=
 */
export async function handleGenericWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const apiKey = (req.headers["x-agency-key"] as string) || (req.query.apiKey as string) || (req.body.apiKey as string);

    if (!apiKey) {
      ApiResponse.error(res, "Missing 'x-agency-key' header or apiKey parameter.", 401);
      return;
    }

    // Resolve tenant by API Key
    const tenant = await Tenant.findOne({
      "leadIngestionSettings.webhookApiKey": apiKey,
    });

    if (!tenant) {
      ApiResponse.error(res, "Invalid or unrecognized agency API Key.", 403);
      return;
    }

    const {
      customerName,
      name,
      phoneNumber,
      phone,
      mobile,
      email,
      project,
      projectName,
      preferredLocation,
      location,
      budget,
      purpose,
      notes,
      source = "Landing Page Webhook",
      campaignName,
      campaign,
      adSetName,
      adName,
      buyingTimeline,
      paymentPreference,
    } = req.body;

    const resolvedName = customerName || name || "Online Lead";
    const rawPhone = phoneNumber || phone || mobile;

    if (!rawPhone) {
      ApiResponse.error(res, "Missing required field: 'phoneNumber' or 'phone'.", 400);
      return;
    }

    const normPhone = normalizePhoneNumber(rawPhone);
    const cleanPhone = normPhone.formatted || cleanRawPhone(rawPhone);

    // Deduplication check
    const dedup = await findTenantDuplicateLead(cleanPhone, tenant._id);

    const scores = calculateLeadScoreAndTemperature({
      budget: Number(budget) || 0,
      financialReadiness: "Yes",
      buyingTimeline: buyingTimeline || "Within 1 Month",
      phoneNumber: cleanPhone,
    } as any);

    const leadDoc = await Lead.create({
      tenantId: tenant._id,
      assignedTenantName: tenant.name,
      customerName: String(resolvedName).trim(),
      phoneNumber: cleanPhone,
      email: email ? String(email).trim() : undefined,
      projectName: projectName || project || undefined,
      preferredLocation: preferredLocation || location || undefined,
      budget: Number(budget) || undefined,
      purpose: purpose || undefined,
      status: "unassigned_pool", // Staging Holding Pool
      ingestionChannel: "generic_webhook",
      routingStatus: "assigned",
      source: source || "Landing Page",
      campaignName: campaignName || campaign || "Web Campaign",
      adSetName: adSetName || undefined,
      adName: adName || undefined,
      notes: notes || undefined,
      buyingTimeline: buyingTimeline || "Within 1 Month",
      paymentPreference: paymentPreference || "Flexible",
      rawPayload: req.body,
      leadScore: scores.leadScore,
      leadTemperature: scores.leadTemperature,
      duplicateFlag: {
        isDuplicate: Boolean(dedup?.isDuplicate),
        originalLeadId: dedup?.existingLead?._id,
        originalLeadAssignedTo: dedup?.assignedAgentName,
        originalLeadStatus: dedup?.leadStatus,
        matchedPhone: dedup?.matchedPhone,
        detectionDate: dedup?.isDuplicate ? new Date() : undefined,
      },
    });

    // Notify tenant admins via SSE
    sseService.broadcastToTenant(tenant._id, "LEAD_INGESTED", {
      type: "LEAD_INGESTED",
      title: "New Webhook Lead Ingested",
      message: `Lead ${leadDoc.customerName} ingested into Campaign Holding Pool.`,
      data: {
        leadId: leadDoc._id,
        customerName: leadDoc.customerName,
        channel: "generic_webhook",
        isDuplicate: leadDoc.duplicateFlag?.isDuplicate,
      },
    });

    ApiResponse.success(
      res,
      {
        leadId: leadDoc._id,
        status: leadDoc.status,
        isDuplicate: leadDoc.duplicateFlag?.isDuplicate,
        duplicateDetails: leadDoc.duplicateFlag?.isDuplicate
          ? {
              originalLeadId: dedup?.existingLead?._id,
              assignedAgent: dedup?.assignedAgentName,
              status: dedup?.leadStatus,
            }
          : undefined,
      },
      "Lead ingested successfully into Campaign Holding Pool.",
      201
    );
  } catch (error) {
    next(error);
  }
}

/**
 * 4. Get Ingestion Configuration & API Key for the current Tenant
 * GET /api/webhooks/config
 */
export async function getTenantWebhookConfig(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const userRole = req.userRole || req.user?.role;
    let tenantId = req.tenantId || req.user?.tenantId;

    if (userRole === "SuperAdmin" && req.query.tenantId && req.query.tenantId !== "All") {
      tenantId = req.query.tenantId;
    }

    if (!tenantId) {
      ApiResponse.error(res, "Tenant context required.", 400);
      return;
    }

    let tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      ApiResponse.error(res, "Tenant not found.", 404);
      return;
    }

    // Auto-generate key if missing
    if (!tenant.leadIngestionSettings?.webhookApiKey) {
      const newKey = generateAgencyApiKey();
      tenant.leadIngestionSettings = {
        ...(tenant.leadIngestionSettings || {}),
        webhookApiKey: newKey,
      };
      await tenant.save();
    }

    const host = req.get("host") || "app.estatavision.com";
    const protocol = req.protocol === "https" || req.get("x-forwarded-proto") === "https" ? "https" : "http";
    const baseUrl = `${protocol}://${host}`;

    ApiResponse.success(res, {
      tenantId: tenant._id,
      tenantName: tenant.name,
      webhookApiKey: tenant.leadIngestionSettings?.webhookApiKey,
      metaPageId: tenant.leadIngestionSettings?.metaPageId || "",
      metaPageName: tenant.leadIngestionSettings?.metaPageName || "",
      hasMetaPageToken: Boolean(tenant.leadIngestionSettings?.metaPageAccessToken),
      metaConnectedAt: tenant.leadIngestionSettings?.metaConnectedAt || null,
      metaTokenStatus: tenant.leadIngestionSettings?.metaTokenStatus || (tenant.leadIngestionSettings?.metaPageAccessToken ? "valid" : "untested"),
      metaVerifyToken: process.env.META_VERIFY_TOKEN || "estatavision_meta_verify_token_2026",
      metaCallbackUrl: `${baseUrl}/api/webhooks/meta`,
      genericIngestionUrl: `${baseUrl}/api/webhooks/leads/ingest`,
      sampleCurl: `curl -X POST "${baseUrl}/api/webhooks/leads/ingest" \\
  -H "Content-Type: application/json" \\
  -H "x-agency-key: ${tenant.leadIngestionSettings?.webhookApiKey}" \\
  -d '{"customerName": "John Smith", "phoneNumber": "+201012345678", "projectName": "Point 90", "budget": 4500000, "campaignName": "Spring 2026"}'`,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * 5. Regenerate API Key for Tenant
 * POST /api/webhooks/regenerate-key
 */
export async function regenerateTenantApiKey(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const tenantId = req.tenantId || req.user?.tenantId;
    if (!tenantId) {
      ApiResponse.error(res, "Tenant context required.", 400);
      return;
    }

    const newKey = generateAgencyApiKey();
    await Tenant.findByIdAndUpdate(tenantId, {
      $set: { "leadIngestionSettings.webhookApiKey": newKey },
    });

    ApiResponse.success(res, { webhookApiKey: newKey }, "Agency API Key regenerated successfully.");
  } catch (error) {
    next(error);
  }
}

/**
 * 6. Get Meta Settings for Current Tenant
 * GET /api/webhooks/meta-settings
 */
export async function getTenantMetaSettings(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const userRole = req.userRole || req.user?.role;
    let tenantId = req.tenantId || req.user?.tenantId;

    if (userRole === "SuperAdmin" && req.query.tenantId && req.query.tenantId !== "All") {
      tenantId = req.query.tenantId;
    }

    if (!tenantId) {
      ApiResponse.error(res, "Tenant context required.", 400);
      return;
    }

    const tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      ApiResponse.error(res, "Tenant workspace not found.", 404);
      return;
    }

    const host = req.get("host") || "app.estatavision.com";
    const protocol = req.protocol === "https" || req.get("x-forwarded-proto") === "https" ? "https" : "http";
    const baseUrl = `${protocol}://${host}`;

    ApiResponse.success(res, {
      tenantId: tenant._id,
      tenantName: tenant.name,
      isConnected: Boolean(tenant.leadIngestionSettings?.metaPageId),
      metaPageId: tenant.leadIngestionSettings?.metaPageId || "",
      metaPageName: tenant.leadIngestionSettings?.metaPageName || "",
      metaConnectedAt: tenant.leadIngestionSettings?.metaConnectedAt || null,
      metaTokenStatus: tenant.leadIngestionSettings?.metaTokenStatus || (tenant.leadIngestionSettings?.metaPageAccessToken ? "valid" : "untested"),
      hasAccessToken: Boolean(tenant.leadIngestionSettings?.metaPageAccessToken),
      metaCallbackUrl: `${baseUrl}/api/webhooks/meta`,
      metaVerifyToken: process.env.META_VERIFY_TOKEN || "estatavision_meta_verify_token_2026",
    });
  } catch (error) {
    next(error);
  }
}

/**
 * 7. Connect / Update Facebook Page ID for Tenant
 * PUT /api/webhooks/meta-settings
 */
export async function updateTenantMetaSettings(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const userRole = req.userRole || req.user?.role;
    let tenantId = req.tenantId || req.user?.tenantId;

    if (userRole === "SuperAdmin" && req.body.tenantId) {
      tenantId = req.body.tenantId;
    }

    if (!tenantId) {
      ApiResponse.error(res, "Tenant context required.", 400);
      return;
    }

    const tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      ApiResponse.error(res, "Tenant workspace not found.", 404);
      return;
    }

    const { metaPageId, metaPageName, metaPageAccessToken } = req.body;

    if (!metaPageId || typeof metaPageId !== "string" || !metaPageId.trim()) {
      ApiResponse.error(res, "Facebook Page ID is required.", 400);
      return;
    }

    const normalizedPageId = metaPageId.trim();

    // Validate format: must be numeric digits
    if (!/^\d+$/.test(normalizedPageId)) {
      ApiResponse.error(res, "Invalid Facebook Page ID format. A Facebook Page ID must consist of numeric digits only.", 400);
      return;
    }

    // Uniqueness check: Ensure no OTHER tenant is mapped to this exact Page ID
    const conflictingTenant = await Tenant.findOne({
      _id: { $ne: tenant._id },
      "leadIngestionSettings.metaPageId": normalizedPageId,
    });

    if (conflictingTenant) {
      ApiResponse.error(
        res,
        `Facebook Page ID "${normalizedPageId}" is already linked to another company ("${conflictingTenant.name}"). Each Facebook Page can only route leads to a single company.`,
        409
      );
      return;
    }

    const resolvedPageName = metaPageName && String(metaPageName).trim() ? String(metaPageName).trim() : tenant.leadIngestionSettings?.metaPageName || tenant.name;

    const updateFields: any = {
      "leadIngestionSettings.metaPageId": normalizedPageId,
      "leadIngestionSettings.metaPageName": resolvedPageName,
      "leadIngestionSettings.metaConnectedAt": new Date(),
    };

    if (metaPageAccessToken && typeof metaPageAccessToken === "string" && metaPageAccessToken.trim()) {
      updateFields["leadIngestionSettings.metaPageAccessToken"] = metaPageAccessToken.trim();
      updateFields["leadIngestionSettings.metaTokenStatus"] = "valid";
    }

    await Tenant.findByIdAndUpdate(tenant._id, { $set: updateFields });

    console.log(`[Meta Settings] Connected Meta Page ID "${normalizedPageId}" (${resolvedPageName}) to Tenant "${tenant.name}" (${tenant._id})`);

    const host = req.get("host") || "app.estatavision.com";
    const protocol = req.protocol === "https" || req.get("x-forwarded-proto") === "https" ? "https" : "http";
    const baseUrl = `${protocol}://${host}`;

    ApiResponse.success(
      res,
      {
        isConnected: true,
        metaPageId: normalizedPageId,
        metaPageName: resolvedPageName,
        metaConnectedAt: updateFields["leadIngestionSettings.metaConnectedAt"],
        hasAccessToken: Boolean(metaPageAccessToken || tenant.leadIngestionSettings?.metaPageAccessToken),
        metaTokenStatus: updateFields["leadIngestionSettings.metaTokenStatus"] || tenant.leadIngestionSettings?.metaTokenStatus || "untested",
        metaCallbackUrl: `${baseUrl}/api/webhooks/meta`,
        metaVerifyToken: process.env.META_VERIFY_TOKEN || "estatavision_meta_verify_token_2026",
      },
      `Facebook Page "${resolvedPageName}" (${normalizedPageId}) has been successfully linked to ${tenant.name}.`
    );
  } catch (error) {
    next(error);
  }
}

/**
 * 8. Disconnect Facebook Page from Tenant
 * DELETE /api/webhooks/meta-settings
 */
export async function disconnectTenantMetaSettings(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const userRole = req.userRole || req.user?.role;
    let tenantId = req.tenantId || req.user?.tenantId;

    if (userRole === "SuperAdmin" && (req.query.tenantId || req.body.tenantId)) {
      tenantId = req.query.tenantId || req.body.tenantId;
    }

    if (!tenantId) {
      ApiResponse.error(res, "Tenant context required.", 400);
      return;
    }

    const tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      ApiResponse.error(res, "Tenant workspace not found.", 404);
      return;
    }

    await Tenant.findByIdAndUpdate(tenant._id, {
      $unset: {
        "leadIngestionSettings.metaPageId": 1,
        "leadIngestionSettings.metaPageName": 1,
        "leadIngestionSettings.metaPageAccessToken": 1,
        "leadIngestionSettings.metaConnectedAt": 1,
        "leadIngestionSettings.metaTokenStatus": 1,
      },
    });

    console.log(`[Meta Settings] Disconnected Meta Page from Tenant "${tenant.name}" (${tenant._id})`);

    ApiResponse.success(res, { isConnected: false }, "Facebook Page connection removed successfully.");
  } catch (error) {
    next(error);
  }
}

/**
 * 9. Super Admin Global Meta Leads Monitor
 * GET /api/webhooks/meta-leads
 */
export async function getGlobalMetaLeads(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const userRole = req.userRole || req.user?.role;
    if (userRole !== "SuperAdmin") {
      ApiResponse.error(res, "Access denied: Super Admin privilege required.", 403);
      return;
    }

    const {
      page = "1",
      limit = "25",
      routingStatus = "all", // "all" | "assigned" | "unmatched_page"
      tenantId,
      metaPageId,
      search,
      dateFrom,
      dateTo,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    const filter: any = { ingestionChannel: "meta_webhook" };

    if (routingStatus && routingStatus !== "all") {
      filter.routingStatus = routingStatus;
    }

    if (tenantId && tenantId !== "all" && tenantId !== "All") {
      const tidStr = String(tenantId);
      const tidObj = mongoose.Types.ObjectId.isValid(tidStr) ? new mongoose.Types.ObjectId(tidStr) : tidStr;
      filter.tenantId = { $in: [tidStr, tidObj] };
    }

    if (metaPageId && metaPageId !== "all") {
      filter.metaPageId = String(metaPageId).trim();
    }

    if (search && String(search).trim()) {
      const s = String(search).trim();
      filter.$or = [
        { customerName: { $regex: s, $options: "i" } },
        { phoneNumber: { $regex: s, $options: "i" } },
        { email: { $regex: s, $options: "i" } },
        { projectName: { $regex: s, $options: "i" } },
        { campaignName: { $regex: s, $options: "i" } },
        { formName: { $regex: s, $options: "i" } },
        { metaLeadId: { $regex: s, $options: "i" } },
        { metaPageId: { $regex: s, $options: "i" } },
      ];
    }

    if (dateFrom || dateTo) {
      filter.createdAt = {};
      if (dateFrom) filter.createdAt.$gte = new Date(dateFrom as string);
      if (dateTo) filter.createdAt.$lte = new Date(dateTo as string);
    }

    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10) || 25));
    const skip = (pageNum - 1) * limitNum;

    const sortOption: any = {};
    sortOption[sortBy as string] = sortOrder === "asc" ? 1 : -1;

    const [leads, totalCount, totalMetaLeads, assignedCount, unmatchedCount, connectedTenants] = await Promise.all([
      Lead.find(filter)
        .populate("tenantId", "name subscriptionStatus logoUrl")
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Lead.countDocuments(filter),
      Lead.countDocuments({ ingestionChannel: "meta_webhook" }),
      Lead.countDocuments({ ingestionChannel: "meta_webhook", routingStatus: "assigned" }),
      Lead.countDocuments({ ingestionChannel: "meta_webhook", routingStatus: "unmatched_page" }),
      Tenant.find({ "leadIngestionSettings.metaPageId": { $exists: true, $ne: "" } })
        .select("_id name leadIngestionSettings.metaPageId leadIngestionSettings.metaPageName leadIngestionSettings.metaConnectedAt")
        .lean(),
    ]);

    ApiResponse.success(
      res,
      {
        leads,
        stats: {
          totalMetaLeads,
          assignedCount,
          unmatchedCount,
          connectedPagesCount: connectedTenants.length,
          connectedTenants: connectedTenants.map((t) => ({
            tenantId: t._id,
            tenantName: t.name,
            metaPageId: t.leadIngestionSettings?.metaPageId,
            metaPageName: t.leadIngestionSettings?.metaPageName || t.name,
            connectedAt: t.leadIngestionSettings?.metaConnectedAt,
          })),
        },
        pagination: {
          currentPage: pageNum,
          totalPages: Math.ceil(totalCount / limitNum),
          totalCount,
          pageSize: limitNum,
        },
      },
      "Global Meta leads retrieved successfully."
    );
  } catch (error) {
    next(error);
  }
}

/**
 * 10. Manually Assign / Re-route an Unmatched Meta Lead to a Tenant
 * POST /api/webhooks/meta-leads/:id/assign-tenant
 */
export async function assignUnmatchedMetaLead(req: any, res: Response, next: NextFunction): Promise<void> {
  try {
    const userRole = req.userRole || req.user?.role;
    if (userRole !== "SuperAdmin") {
      ApiResponse.error(res, "Access denied: Super Admin privilege required.", 403);
      return;
    }

    const { id } = req.params;
    const { targetTenantId } = req.body;

    if (!targetTenantId) {
      ApiResponse.error(res, "Target tenant ID is required.", 400);
      return;
    }

    const targetTenant = await Tenant.findById(targetTenantId);
    if (!targetTenant) {
      ApiResponse.error(res, "Target tenant company not found.", 404);
      return;
    }

    const lead = await Lead.findById(id);
    if (!lead) {
      ApiResponse.error(res, "Lead not found.", 404);
      return;
    }

    lead.tenantId = targetTenant._id;
    lead.assignedTenantName = targetTenant.name;
    lead.routingStatus = "assigned";
    lead.unmatchedReason = undefined;
    lead.notes = (lead.notes || "") + `\n[MANUALLY ROUTED]: Assigned to "${targetTenant.name}" by Super Admin on ${new Date().toLocaleString()}`;

    await lead.save();

    console.log(`[Meta Routing] Super Admin manually routed lead ${lead._id} to Tenant "${targetTenant.name}" (${targetTenant._id})`);

    // Broadcast SSE to newly assigned tenant
    try {
      sseService.broadcastToTenant(targetTenant._id, "LEAD_INGESTED", {
        type: "LEAD_INGESTED",
        title: "Meta Lead Routed to Holding Pool",
        message: `Lead ${lead.customerName} has been routed to your holding pool by Super Admin.`,
        data: {
          leadId: lead._id,
          customerName: lead.customerName,
          phoneNumber: lead.phoneNumber,
          channel: "meta_webhook",
        },
      });
    } catch (sseErr) {
      console.warn("[Meta Routing] SSE broadcast notice:", sseErr);
    }

    ApiResponse.success(
      res,
      {
        leadId: lead._id,
        tenantId: targetTenant._id,
        tenantName: targetTenant.name,
        routingStatus: lead.routingStatus,
      },
      `Lead successfully routed to "${targetTenant.name}".`
    );
  } catch (error) {
    next(error);
  }
}

export default {
  verifyMetaWebhook,
  handleMetaWebhook,
  handleGenericWebhook,
  getTenantWebhookConfig,
  regenerateTenantApiKey,
  getTenantMetaSettings,
  updateTenantMetaSettings,
  disconnectTenantMetaSettings,
  getGlobalMetaLeads,
  assignUnmatchedMetaLead,
};
