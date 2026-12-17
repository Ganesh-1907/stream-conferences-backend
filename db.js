import mongoose from 'mongoose';
import { User } from './models/User.js';
import { Conference } from './models/Conference.js';
import { CourseCohort } from './models/CourseCohort.js';
import { generateSlug, sanitizeSubdomain } from './services/slug.js';
import { ensureInitialCohort } from './services/cohortService.js';
import crypto from 'crypto';
import { hashPassword, isHashed, verifyPassword } from './services/password.js';
import { encryptPassword } from './services/passwordVault.js';

const MONGO_URI = process.env.DATABASE_URL || 'mongodb://localhost:27017/stream-conf';

export async function connectDB() {
  try {
    await mongoose.connect(MONGO_URI);
    // Never print the credentials that may be embedded in the connection string.
    console.log(`[Database] Connected to MongoDB at: ${MONGO_URI.replace(/\/\/[^@/]*@/, '//***@')}`);
    await hashLegacyPasswords();
    await seedUsers();
    await migrateEventDates();
    await migrateEventSites();
    await migrateCourseCohorts();
    await migrateVisibility();
  } catch (error) {
    console.error('[Database] Connection error:', error);
    process.exit(1);
  }
}

// Backfill eventDate for legacy documents that only stored a status ('upcoming'/'past') in `date`
async function migrateEventDates() {
  const now = Date.now();
  const pastDate = new Date(now - 60 * 24 * 60 * 60 * 1000); // ~60 days ago
  const upcomingDate = new Date(now + 60 * 24 * 60 * 60 * 1000); // ~60 days from now

  try {
    const confs = await Conference.find({ eventDate: { $exists: false } });
    for (const c of confs) {
      c.eventDate = c._doc && c._doc.date === 'past' ? pastDate : upcomingDate;
      await c.save();
    }
    if (confs.length) console.log(`[Database] Migrated eventDate for ${confs.length} conference(s)`);

    // Backfill slugs for documents created before the slug field existed
    const confsNoSlug = await Conference.find({ slug: { $exists: false } });
    for (const c of confsNoSlug) {
      c.slug = generateSlug(c.title || 'conference', 'conf');
      await c.save();
    }
    if (confsNoSlug.length) console.log(`[Database] Backfilled slug for ${confsNoSlug.length} conference(s)`);
  } catch (err) {
    console.error('[Database] eventDate migration failed:', err);
  }
}

// Backfill subdomain + startDate/endDate for legacy events so subdomain routing works on existing data.
async function migrateEventSites() {
  try {
    const confs = await Conference.find({ subdomain: { $exists: false } });
    for (const c of confs) {
      const base = sanitizeSubdomain(c.subdomain || c.slug || c.title || 'conference');
      let candidate = base;
      let suffix = 2;
      while (await Conference.findOne({ subdomain: candidate, _id: { $ne: c._id } })) {
        candidate = `${base}-${suffix}`;
        suffix += 1;
      }
      c.subdomain = candidate;
      if (!c.startDate) c.startDate = c.eventDate;
      if (!c.endDate) c.endDate = c.eventDate;
      await c.save();
    }
    if (confs.length) console.log(`[Database] Backfilled subdomain for ${confs.length} conference(s)`);
  } catch (err) {
    console.error('[Database] event site migration failed:', err);
  }
}

// Backfill the visibility field for legacy conferences seeded before the field existed.
// The schema default is 'private'; these docs have no field at all, which made the
// admin list, mentor list, and public site disagree. Idempotent.
async function migrateVisibility() {
  try {
    const confs = await Conference.find({ visibility: { $exists: false } });
    for (const c of confs) {
      c.visibility = 'private';
      await c.save();
    }
    if (confs.length) {
      console.log(`[Database] Backfilled visibility='private' for ${confs.length} conference(s)`);
    }
  } catch (err) {
    console.error('[Database] visibility migration failed:', err);
  }
}

// Backfill an initial cohort (Year = course year, Batch = 1) for every course that has none.
// Also repairs data left behind by deletions that did not cascade:
//  - cohorts whose parent conference no longer exists (orphans)
//  - conferences whose currentCohortId points at a deleted cohort
async function migrateCourseCohorts() {
  try {
    const conferences = await Conference.find();
    const liveIds = new Set(conferences.map((c) => String(c._id)));

    let removedOrphans = 0;
    const allCohorts = await CourseCohort.find({ courseType: 'conference' });
    for (const cohort of allCohorts) {
      if (!liveIds.has(String(cohort.courseId))) {
        await cohort.deleteOne();
        removedOrphans += 1;
      }
    }
    if (removedOrphans) {
      console.log(`[Database] Removed ${removedOrphans} orphan cohort(s) with no parent conference`);
    }

    let repaired = 0;
    let backfilledContent = 0;
    for (const c of conferences) {
      const cohorts = await CourseCohort.find({ courseType: 'conference', courseId: c._id }).lean();
      if (!cohorts.length) {
        if (c.currentCohortId) {
          c.currentCohortId = null;
          await c.save();
        }
        await ensureInitialCohort('conference', c);
        repaired += 1;
        continue;
      }
      // Sync currentCohortId with whichever cohort is explicitly primary.
      // If no cohort is primary, currentCohortId stays null so the root
      // subdomain opens the main conference (parent) content.
      const primary = cohorts.find((ch) => ch.isCurrent) || null;
      const desiredId = primary ? String(primary._id) : '';
      if (String(c.currentCohortId || '') !== desiredId) {
        c.currentCohortId = primary ? primary._id : null;
        await c.save();
        repaired += 1;
      }
      // Enforce at most one primary cohort per conference.
      const primaries = cohorts.filter((ch) => ch.isCurrent);
      if (primaries.length > 1) {
        await CourseCohort.updateMany(
          { courseType: 'conference', courseId: c._id, _id: { $ne: primaries[0]._id } },
          { isCurrent: false }
        );
      }
      // Cohorts are fully independent: never copy parent content into them.
      // Only backfill an empty cohort title from parent title (shell identity).
      for (const ch of cohorts) {
        if (!ch.title && c.title) {
          await CourseCohort.findByIdAndUpdate(ch._id, { $set: { title: c.title } });
          backfilledContent += 1;
        }
      }
    }

    if (repaired) {
      console.log(`[Database] Backfilled initial cohort for ${repaired} conference(s)`);
    }
    if (backfilledContent) {
      console.log(`[Database] Backfilled empty cohort title from parent for ${backfilledContent} cohort(s)`);
    }
  } catch (err) {
    console.error('[Database] course cohort migration failed:', err);
  }
}

// One-time conversion: replace any plain-text password with a hash. Safe to run on every start.
async function hashLegacyPasswords() {
  try {
    const users = await User.find({}).select('_id password role').lean();
    let converted = 0;
    for (const u of users) {
      if (typeof u.password === 'string' && u.password && !isHashed(u.password)) {
        const upgrade = { password: await hashPassword(u.password) };
        if (u.role === 'mentor') upgrade.passwordCipher = encryptPassword(u.password);
        await User.updateOne({ _id: u._id }, { $set: upgrade });
        converted += 1;
      }
    }
    if (converted) console.log(`[Database] Hashed ${converted} plain-text password(s)`);
  } catch (err) {
    console.error('[Database] password hashing migration failed:', err);
  }
}

// Passwords that shipped as defaults in earlier versions and must never stay in use.
const KNOWN_DEFAULT_PASSWORDS = ['admin123', 'mentor123'];

// Seeding logic
async function seedUsers() {
  try {
    // First run only: when the database has no administrator at all, create one. The password is
    // never a well-known default: it comes from ADMIN_INITIAL_PASSWORD or is generated randomly,
    // and the account is flagged so the person must choose their own at first sign-in.
    const adminCount = await User.countDocuments({ role: 'admin' });
    if (adminCount === 0) {
      const configured = process.env.ADMIN_INITIAL_PASSWORD;
      const usable = typeof configured === 'string' && configured.length >= 8;
      const password = usable ? configured : crypto.randomBytes(12).toString('base64url');
      await User.create({
        username: 'admin',
        password,
        email: process.env.ADMIN_EMAIL || 'admin@streamconferences.com',
        role: 'admin',
        isTempPassword: true
      });
      if (usable) {
        console.log('[Database] Created the first administrator "admin" with the password from ADMIN_INITIAL_PASSWORD. It must be changed at first sign-in.');
      } else {
        console.log(`[Database] Created the first administrator "admin". One-time password: ${password} (shown only now; it must be changed at first sign-in).`);
      }
    }

    // Demo mentor account: only when explicitly requested (local development).
    if (process.env.SEED_DEMO_USERS === 'true') {
      const mentorExists = await User.findOne({ username: 'mentor' });
      if (!mentorExists) {
        await User.create({
          username: 'mentor',
          password: 'mentor123',
          email: process.env.EMAIL_USER || 'mentor@streamconferences.com',
          role: 'mentor',
          isTempPassword: true
        });
        console.log('[Database] Seeded demo mentor (SEED_DEMO_USERS=true).');
      }
    }

    await flagDefaultPasswords();
  } catch (err) {
    console.error('[Database] User seeding failed:', err);
  }
}

// Any account still using one of the old well-known default passwords is forced to pick a new
// one at its next sign-in (the admin console already enforces this for isTempPassword accounts).
async function flagDefaultPasswords() {
  try {
    const users = await User.find({ isTempPassword: { $ne: true } }).select('_id username password').limit(500).lean();
    for (const u of users) {
      for (const candidate of KNOWN_DEFAULT_PASSWORDS) {
        if ((await verifyPassword(candidate, u.password)).valid) {
          await User.updateOne({ _id: u._id }, { $set: { isTempPassword: true } });
          console.warn(`[Security] "${u.username}" still uses a well-known default password; a change will be required at next sign-in.`);
          break;
        }
      }
    }
  } catch (err) {
    console.error('[Database] default-password check failed:', err);
  }
}
