import express from "express";
import path from "path";
import mongoose from "mongoose";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { initMongooseFallback } from "./src/utils/fileDb.ts";
import Tenant from "./src/models/Tenant.ts";
import User from "./src/models/User.ts";
import Lead from "./src/models/Lead.ts";
import Favorite from "./src/models/Favorite.ts";
import Notification from "./src/models/Notification.ts";
import SystemSettings from "./src/models/SystemSettings.ts";
import Questionnaire from "./src/models/Questionnaire.ts";
import Subscription from "./src/models/Subscription.ts";
import apiRouter from "./src/routes/api.ts";
import webhookRoutes from "./src/routes/webhookRoutes.ts";
import dynamicCors from "./src/config/cors.ts";
import errorHandler from "./src/middleware/errorHandler.ts";
import { tenantResolver } from "./src/middleware/tenantResolver.ts";

dotenv.config();

const PORT = process.env.NODE_ENV === "production" && process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/estatematch";

/**
 Perform automatic seeding of default tenants, users, and migrate existing CRM data to have a tenantId.
*/
async function seedAndMigrateData(): Promise<void> {
  try {
    console.log("[Seeding] Running Seeding and Migration checks...");

    // 1. Seed Tenants
    const tenantCount = await Tenant.countDocuments({});
    const defaultTenantId = "60d5ecb8b39e6a2b7c123456";
    let apexTenant = null;

    if (tenantCount === 0) {
      console.log("[Seeding] No tenants found. Seeding default tenants...");
      apexTenant = await Tenant.create({
        _id: defaultTenantId as any,
        name: "Apex Realty",
        status: "Active",
        subscriptionType: "Premium"
      });
      await Tenant.create({
        name: "Elite Properties",
        status: "Active",
        subscriptionType: "Basic"
      });
    } else {
      apexTenant = await Tenant.findById(defaultTenantId);
      if (!apexTenant) {
        console.log("[Seeding] Creating default Apex Realty tenant...");
        apexTenant = await Tenant.create({
          _id: defaultTenantId as any,
          name: "Apex Realty",
          status: "Active",
          subscriptionType: "Premium"
        });
      }
    }

    // 2. Seed Users
    const userCount = await User.countDocuments({});
    if (userCount === 0) {
      console.log("[Seeding] No users found. Seeding default users...");
      const bcrypt = await import("bcryptjs");
      const superHash = bcrypt.default.hashSync("super123", 10);
      const apexAdminHash = bcrypt.default.hashSync("apex123", 10);
      const apexAgentHash = bcrypt.default.hashSync("agent123", 10);

      // Create Super Admin
      await User.create({
        name: "Super Admin",
        email: "super@estatematch.com",
        password: superHash,
        role: "SuperAdmin",
        // tenantId: null,
        tenantId: undefined, // تم التغيير إلى undefined
        status: "Active"
      });

      // Create Apex Realty Admin
      await User.create({
        name: "Apex Admin",
        email: "apex.admin@estatematch.com",
        password: apexAdminHash,
        role: "AgencyAdmin",
        tenantId: apexTenant._id,
        status: "Active"
      });

      // Create Apex Realty Broker
      await User.create({
        name: "Apex Agent",
        email: "apex.agent@estatematch.com",
        password: apexAgentHash,
        role: "Agent",
        tenantId: apexTenant._id,
        status: "Active"
      });

      // Seed Elite users
      const eliteTenant = await Tenant.findOne({ name: "Elite Properties" });
      if (eliteTenant) {
        const eliteAdminHash = bcrypt.default.hashSync("elite123", 10);
        const eliteAgentHash = bcrypt.default.hashSync("agent123", 10);

        await User.create({
          name: "Elite Admin",
          email: "elite.admin@estatematch.com",
          password: eliteAdminHash,
          role: "AgencyAdmin",
          tenantId: eliteTenant._id,
          status: "Active"
        });

        await User.create({
          name: "Elite Agent",
          email: "elite.agent@estatematch.com",
          password: eliteAgentHash,
          role: "Agent",
          tenantId: eliteTenant._id,
          status: "Active"
        });
      }
    }

    // 3. Migrate existing Tenant Layer collections by populating tenantId
    console.log("[Migration] Running tenantId migration on CRM Layer...");

    const leadUpdate = await Lead.updateMany(
      { $or: [{ tenantId: { $exists: false } }, { tenantId: null }] },
      { $set: { tenantId: defaultTenantId } }
    );
    console.log("[Migration] Leads updated with default tenant:", leadUpdate);

    const favoriteUpdate = await Favorite.updateMany(
      { $or: [{ tenantId: { $exists: false } }, { tenantId: null }] },
      { $set: { tenantId: defaultTenantId } }
    );
    console.log("[Migration] Favorites updated with default tenant:", favoriteUpdate);

    const notificationUpdate = await Notification.updateMany(
      { $or: [{ tenantId: { $exists: false } }, { tenantId: null }] },
      { $set: { tenantId: defaultTenantId } }
    );
    console.log("[Migration] Notifications updated with default tenant:", notificationUpdate);

    const questionnaireUpdate = await Questionnaire.updateMany(
      { $or: [{ tenantId: { $exists: false } }, { tenantId: null }] },
      { $set: { tenantId: defaultTenantId } }
    );
    console.log("[Migration] Questionnaires updated with default tenant:", questionnaireUpdate);

    const settingsUpdate = await (SystemSettings as any).updateMany(
      { $or: [{ tenantId: { $exists: false } }, { tenantId: null }] },
      { $set: { tenantId: defaultTenantId } }
    );
    console.log("[Migration] SystemSettings updated with default tenant:", settingsUpdate);

    // 4. Ensure every staff member has a permanent, unique staffId
    console.log("[Migration] Checking staff ID assignment for all users...");
    const usersNeedingStaffId = await User.find({
      $or: [{ staffId: { $exists: false } }, { staffId: null }, { staffId: "" }]
    }).sort({ createdAt: 1, _id: 1 });

    if (usersNeedingStaffId.length > 0) {
      console.log(`[Migration] Found ${usersNeedingStaffId.length} user(s) missing staffId. Assigning unique IDs...`);
      const allStaffWithId = await User.find({ staffId: { $regex: /^STF-\d+$/i } }).select("staffId").lean();

      let maxSeq = 0;
      for (const u of allStaffWithId) {
        if (u.staffId) {
          const num = parseInt(u.staffId.replace(/STF-/i, ""), 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        }
      }

      for (const user of usersNeedingStaffId) {
        maxSeq++;
        const newStaffId = `STF-${String(maxSeq).padStart(6, "0")}`;
        await User.updateOne({ _id: user._id }, { $set: { staffId: newStaffId } });
        console.log(`[Migration] Assigned staffId ${newStaffId} to user ${user.name} (${user.email})`);
      }
    }

    // 5. Audit questionnaire lead connections
    console.log("[Migration] Auditing questionnaire lead connections...");
    const allQuestionnaires = await Questionnaire.find({}).lean();
    for (const q of allQuestionnaires) {
      let linkedLead: any = await Lead.findOne({ questionnaire: q._id }).lean();
      if (!linkedLead && q.lead) {
        const leadCandidate: any = await Lead.findById(q.lead).lean();
        if (leadCandidate) {
          if (
            (!leadCandidate.questionnaire && leadCandidate.customerName === q.customerName && leadCandidate.phoneNumber === q.phoneNumber) ||
            (leadCandidate.questionnaire && String(leadCandidate.questionnaire) === String(q._id))
          ) {
            linkedLead = leadCandidate;
          }
        }
      }
      if (linkedLead) {
        await Questionnaire.updateOne(
          { _id: q._id },
          { $set: { convertedToLead: true, lead: linkedLead._id } }
        );
      } else {
        await Questionnaire.updateOne(
          { _id: q._id },
          { $set: { convertedToLead: false, lead: null } }
        );
      }
    }

    const apexAgent = await User.findOne({ email: "apex.agent@estatematch.com" });
    if (apexAgent) {
      if (apexAgent.role !== "Agent") {
        apexAgent.role = "Agent";
        await apexAgent.save();
        console.log("[Migration] Updated apex.agent@estatematch.com role to 'Agent'");
      }

      let brokerSub = await (Subscription as any).findOne({ userId: apexAgent._id });
      if (!brokerSub) {
        brokerSub = await Subscription.create({
          tenantId: apexAgent.tenantId || defaultTenantId,
          userId: apexAgent._id,
          planType: "Broker",
          billingCycle: "monthly",
          price: 400,
          status: "Active",
          includedStaffLicenses: 1,
          addonStaffLicenses: 0,
          startDate: new Date(),
          endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          nextBillingDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          paymentGateway: "Fawry",
          autoRenew: true,
        });
        console.log("[Migration] Created Broker subscription for apex.agent@estatematch.com");
      }
    }

    // Migrate legacy 'NI' lead status to 'Not Interested'
    const niMigrateRes = await Lead.updateMany({ status: "NI" }, { $set: { status: "Not Interested" } });
    if (niMigrateRes.modifiedCount > 0) {
      console.log(`[Migration] Successfully updated ${niMigrateRes.modifiedCount} leads from 'NI' to 'Not Interested'.`);
    }

    // ==========================================
    // Team Leadership Architecture Migration
    // Migrate legacy direct Staff-to-Manager assignments into Team entities
    // ==========================================
    try {
      const Team = (await import("./src/models/Team.ts")).default;
      const teamLeaders = await User.find({
        role: "Team Leader",
        tenantId: { $ne: null }
      }).lean();

      for (const tl of teamLeaders) {
        const assignedStaffFromDoc = (tl.assignedStaffIds || []).map((id: any) => String(id));
        const staffReportingToTL = await User.find({
          tenantId: tl.tenantId,
          $or: [
            { _id: { $in: assignedStaffFromDoc } },
            { managerId: tl._id }
          ]
        }).select("_id").lean();

        const memberIds = Array.from(new Set([
          ...assignedStaffFromDoc,
          ...staffReportingToTL.map((s: any) => String(s._id))
        ])).filter((id) => id !== String(tl._id));

        // Find sales managers managing this team leader
        const salesManagers = await User.find({
          tenantId: tl.tenantId,
          role: "Sales Manager",
          $or: [
            { assignedTeamLeaderIds: tl._id },
            { _id: tl.managerId }
          ]
        }).select("_id").lean();
        const salesManagerIds = salesManagers.map((sm: any) => String(sm._id));

        // Check if a team already exists for this team leader or member group
        let existingTeam = await Team.findOne({
          tenantId: tl.tenantId,
          $or: [
            { teamLeaderIds: tl._id },
            { name: `${tl.name}'s Team` }
          ]
        });

        if (!existingTeam) {
          existingTeam = await Team.create({
            tenantId: tl.tenantId,
            name: `${tl.name}'s Team`,
            status: "Active",
            teamLeaderIds: [tl._id],
            salesManagerIds: salesManagerIds,
            memberIds: memberIds,
            description: `Team led by ${tl.name}`
          });
          console.log(`[Migration] Created Team "${existingTeam.name}" for tenant ${tl.tenantId} with ${memberIds.length} members`);
        } else {
          // Ensure members, leaders, and managers are synced
          const updatedLeaders = Array.from(new Set([...(existingTeam.teamLeaderIds || []).map(String), String(tl._id)]));
          const updatedMembers = Array.from(new Set([...(existingTeam.memberIds || []).map(String), ...memberIds]));
          const updatedManagers = Array.from(new Set([...(existingTeam.salesManagerIds || []).map(String), ...salesManagerIds]));

          await Team.updateOne(
            { _id: existingTeam._id },
            {
              $set: {
                teamLeaderIds: updatedLeaders,
                memberIds: updatedMembers,
                salesManagerIds: updatedManagers
              }
            }
          );
        }

        // Sync teamIds to users
        const allTeamUsers = Array.from(new Set([String(tl._id), ...salesManagerIds, ...memberIds]));
        if (allTeamUsers.length > 0) {
          await User.updateMany(
            { _id: { $in: allTeamUsers } },
            { $addToSet: { teamIds: existingTeam._id } }
          );
        }
      }
    } catch (teamMigrateErr) {
      console.warn("[Migration] Team leadership auto-migration notice:", teamMigrateErr);
    }

    // Auto-sync internal chat management channels for all tenants
    try {
      const { syncTenantGroupChannels } = await import("./src/utils/chatRoleScope.ts");
      const allTenants = await Tenant.find({}).lean();
      for (const t of allTenants) {
        await syncTenantGroupChannels(String(t._id), (t as any).name || (t as any).companyName);
      }
    } catch (chatSyncErr) {
      console.warn("[Migration] Tenant group channels auto-sync notice:", chatSyncErr);
    }

    console.log("[Seeding] Seeding and Migration checks completed successfully.");
  } catch (err) {
    console.error("[Seeding] Error in seedAndMigrateData:", err);
  }
}

export async function connectDB(): Promise<void> {
  const isProduction = process.env.NODE_ENV === "production";
  const mongoUri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/estatematch";

  if (isProduction && (!process.env.MONGODB_URI || process.env.MONGODB_URI.trim() === "")) {
    console.error("======================================================================");
    console.error("[CRITICAL FATAL ERROR] MONGODB_URI environment variable is missing in Production.");
    console.error("The application cannot start without a valid MongoDB connection in Production.");
    console.error("======================================================================");
    process.exit(1);
  }

  try {
    console.log(`Connecting to MongoDB (${isProduction ? "Production" : "Development"})...`);

    // MongoDB connection options with 30,000ms timeout
    const timeoutMs = process.env.MONGODB_CONNECT_TIMEOUT_MS ? parseInt(process.env.MONGODB_CONNECT_TIMEOUT_MS) : 30000;
    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
    });

    console.log("MongoDB connected successfully.");

    // Safely drop obsolete index and perform migrations
    try {
      const db = mongoose.connection.db;
      if (db) {
        const userCols = await db.listCollections({ name: "users" }).toArray();
        if (userCols.length > 0) {
          console.log("Unsetting googleId: null on users collection...");
          await db.collection("users").updateMany({ googleId: null }, { $unset: { googleId: 1 } });
          try {
            await db.collection("users").dropIndex("googleId_1");
            console.log("Dropped old googleId_1 index from users collection.");
          } catch (dropErr: any) {
            // ignore if IndexNotFound
          }
        }
        await User.syncIndexes();

        const collections = await db.listCollections({ name: "units" }).toArray();
        if (collections.length > 0) {
          console.log("Checking and dropping obsolete index 'project_1_developer_1_unitNumber_1' from units collection...");
          try {
            await db.collection("units").dropIndex("project_1_developer_1_unitNumber_1");
            console.log("Obsolete index 'project_1_developer_1_unitNumber_1' dropped successfully.");
          } catch (dropErr: any) {
            if (dropErr.codeName === "IndexNotFound" || dropErr.message?.includes("index not found")) {
              console.log("Obsolete index 'project_1_developer_1_unitNumber_1' was already dropped.");
            } else {
              throw dropErr;
            }
          }

          // Migrate existing units to populate propertyType and salesLabel/label if missing
          console.log("Checking if any units are missing the 'propertyType' field...");
          const UnitModel = db.collection("units");
          const unpopulated = await UnitModel.find({ $or: [{ propertyType: { $exists: false } }, { propertyType: "" }] }).toArray();
          if (unpopulated.length > 0) {
            console.log(`Migrating ${unpopulated.length} units to populate propertyType...`);
            const bulk = [];
            for (const u of unpopulated) {
              const raw = u.unitType || "Apartment";
              let pType = "Apartment";
              const lower = raw.toLowerCase().trim();
              if (lower.includes("apartment")) pType = "Apartment";
              else if (lower.includes("penthouse")) pType = "Penthouse";
              else if (lower.includes("townhouse") || lower.includes("town house")) pType = "Townhouse";
              else if (lower.includes("twinhouse") || lower.includes("twin house")) pType = "Twin House";
              else if (lower.includes("villa") || lower.includes("stand-alone") || lower.includes("standalone")) pType = "Villa";
              else if (lower.includes("duplex")) pType = "Duplex";
              else pType = raw.charAt(0).toUpperCase() + raw.slice(1);

              bulk.push({
                updateOne: {
                  filter: { _id: u._id },
                  update: { $set: { propertyType: pType, salesLabel: u.salesLabel || "None" } }
                }
              });
            }
            if (bulk.length > 0) {
              await UnitModel.bulkWrite(bulk);
              console.log("Migration of propertyType completed successfully.");
            }
          }

          // Clear any historical "Ready to Move" or "Fully Finished" values stored in MongoDB
          console.log("Cleaning up historical 'Ready to Move' and 'Fully Finished' unit fields from database...");
          const cleanupDelivery = await UnitModel.updateMany(
            { deliveryDate: "Ready to Move" },
            { $unset: { deliveryDate: 1 } }
          );
          const cleanupFinishing = await UnitModel.updateMany(
            { finishing: "Fully Finished" },
            { $unset: { finishing: 1 } }
          );
          if (cleanupDelivery.modifiedCount > 0 || cleanupFinishing.modifiedCount > 0) {
            console.log(`Successfully unset 'Ready to Move' for ${cleanupDelivery.modifiedCount} units and 'Fully Finished' for ${cleanupFinishing.modifiedCount} units.`);
          }

          // Migrate project locations from "Default Cairo" to correct regions
          console.log("Migrating project locations from Default Cairo to actual locations...");
          const ProjectModel = db.collection("projects");
          const updateBrooks = await ProjectModel.updateMany({ name: "The Brooks", location: "Default Cairo" }, { $set: { location: "New Cairo" } });
          const updatePoint90 = await ProjectModel.updateMany({ name: "Point 90", location: "Default Cairo" }, { $set: { location: "New Cairo" } });
          const updateIvoireEast = await ProjectModel.updateMany({ name: "Ivoire East", location: "Default Cairo" }, { $set: { location: "New Cairo" } });
          const updateIvoireWest = await ProjectModel.updateMany({ name: "Ivoire West", location: "Default Cairo" }, { $set: { location: "Sheikh Zayed" } });
          console.log(`Project location migration finished. Updated Brooks: ${updateBrooks.modifiedCount}, Point 90: ${updatePoint90.modifiedCount}, Ivoire East: ${updateIvoireEast.modifiedCount}, Ivoire West: ${updateIvoireWest.modifiedCount}`);
        }
      }
    } catch (indexError: any) {
      console.warn("Could not run index drop or propertyType migration:", indexError.message || indexError);
    }

    // Run Seeding and Migration
    await seedAndMigrateData();
  } catch (error: any) {
    if (isProduction) {
      console.error("======================================================================");
      console.error("[CRITICAL FATAL ERROR] MongoDB connection failed in Production environment.");
      console.error(`Error details: ${error.message}`);
      console.error("The application cannot start without a real MongoDB database in Production.");
      console.error("Fallback file database is strictly disabled in Production.");
      console.error("======================================================================");
      process.exit(1);
    }

    console.warn("======================================================================");
    console.warn("Notice: MongoDB connection not established in Development mode.");
    console.warn(error.message);
    console.warn("The application will continue to run in fallback/offline mode.");
    console.warn("======================================================================");

    // Fallback to robust file-based storage (Development only)
    initMongooseFallback();

    // Run Seeding and Migration under fallback mode
    await seedAndMigrateData();
  }
}

async function startServer() {
  const app = express();
  app.set("trust proxy", 1);

  app.use(dynamicCors);
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));
  app.use(tenantResolver);

  // Static directories (uploads, public)
  app.use("/public", express.static(path.join(process.cwd(), "public")));
  app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

  // Webhook public routes (Meta Lead Ads, Webhook integrations)
  app.use("/api/webhooks", webhookRoutes);
  app.use("/webhooks", webhookRoutes);

  // API router
  app.use("/api", apiRouter);

  // Error middleware for API and server errors
  app.use(errorHandler);

  // Vite Dev Server or Production Static Handler
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    const publicPath = path.join(process.cwd(), "public");

    // Configure MIME type for webmanifest and standard web assets
    if (express.static.mime && express.static.mime.define) {
      express.static.mime.define({
        "application/manifest+json": ["webmanifest"],
      });
    }

    // 1. Primary static handler for compiled dist bundle
    app.use(
      express.static(distPath, {
        maxAge: "1d",
        setHeaders: (res: express.Response, filePath: string) => {
          if (filePath.endsWith(".webmanifest")) {
            res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
          } else if (filePath.includes("/assets/")) {
            // Immutable caching for hashed Vite production chunks
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else if (filePath.endsWith("index.html")) {
            // Never cache index.html so clients always receive updated asset hashes
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          }
        },
      })
    );

    // 2. Fallback static handler for unbundled public files
    app.use(
      express.static(publicPath, {
        maxAge: "1d",
        setHeaders: (res: express.Response, filePath: string) => {
          if (filePath.endsWith(".webmanifest")) {
            res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
          }
        },
      })
    );

    // 3. Static asset 404 guard: Never let missing JS/CSS/static asset requests fall through to index.html
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
      const isStaticAsset =
        req.path.startsWith("/assets/") ||
        req.path.startsWith("/public/") ||
        req.path.startsWith("/branding/") ||
        /\.(js|mjs|cjs|css|map|json|webmanifest|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$/i.test(req.path);

      if (isStaticAsset) {
        return res.status(404).type("text/plain").send(`Static asset not found: ${req.path}`);
      }
      next();
    });

    // 4. Clean SPA Fallback: All frontend navigation routes (/workspace, /catalog, /settings, etc.) return index.html
    app.get("*", (req: express.Request, res: express.Response) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Bind to port immediately so Cloud Run health checks succeed without delay
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Server] EstataVision server listening on http://0.0.0.0:${PORT}`);
  });

  // Connect to DB asynchronously without blocking server socket binding
  connectDB().catch((err) => {
    console.error("[Database] Asynchronous DB connection error:", err);
  });
}

startServer().catch((err) => {
  console.error("[Server] Fatal startup error:", err);
});

export default connectDB;