import { Router } from "express";
import {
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
} from "../controllers/webhookIngestionController.ts";
import { authenticate, enforceTenantIsolation, requireRoles } from "../middleware/auth.ts";

const router = Router();

// Public Webhook Endpoints (Called by Meta and External Landing Pages)
router.get("/meta", verifyMetaWebhook);
router.get("/facebook", verifyMetaWebhook);
router.get("/leadgen", verifyMetaWebhook);
router.get("/", verifyMetaWebhook);
router.post("/meta", handleMetaWebhook);
router.post("/facebook", handleMetaWebhook);
router.post("/leadgen", handleMetaWebhook);
router.post("/", handleMetaWebhook);
router.post("/leads/ingest", handleGenericWebhook);
router.post("/generic-lead", handleGenericWebhook);
router.post("/ingest", handleGenericWebhook);

// Protected Configuration Endpoints (For Agency Admins & Admins)
router.get("/config", authenticate, enforceTenantIsolation, requireRoles(["SuperAdmin", "AgencyAdmin", "Admin"]), getTenantWebhookConfig);
router.post("/regenerate-key", authenticate, enforceTenantIsolation, requireRoles(["SuperAdmin", "AgencyAdmin", "Admin"]), regenerateTenantApiKey);

// Meta / Facebook Page Integration Management (Per-Tenant)
router.get("/meta-settings", authenticate, enforceTenantIsolation, requireRoles(["SuperAdmin", "AgencyAdmin", "Admin"]), getTenantMetaSettings);
router.put("/meta-settings", authenticate, enforceTenantIsolation, requireRoles(["SuperAdmin", "AgencyAdmin", "Admin"]), updateTenantMetaSettings);
router.post("/meta-settings", authenticate, enforceTenantIsolation, requireRoles(["SuperAdmin", "AgencyAdmin", "Admin"]), updateTenantMetaSettings);
router.delete("/meta-settings", authenticate, enforceTenantIsolation, requireRoles(["SuperAdmin", "AgencyAdmin", "Admin"]), disconnectTenantMetaSettings);

// Super Admin Global Meta Leads Audit & Re-routing
router.get("/meta-leads", authenticate, requireRoles(["SuperAdmin"]), getGlobalMetaLeads);
router.post("/meta-leads/:id/assign-tenant", authenticate, requireRoles(["SuperAdmin"]), assignUnmatchedMetaLead);

export default router;
