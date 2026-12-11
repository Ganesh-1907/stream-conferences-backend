import { Conference } from '../models/Conference.js';
import { CourseCohort } from '../models/CourseCohort.js';
import { Registration } from '../models/Registration.js';
import { Order } from '../models/Order.js';
import { Abstract } from '../models/Abstract.js';
import { Contact } from '../models/Contact.js';
import { ChatSession } from '../models/ChatSession.js';
import { ChatMessage } from '../models/ChatMessage.js';
import { MentorProfile } from '../models/MentorProfile.js';
import { getUserContext } from '../middleware/auth.js';
import { generateSlug, sanitizeSubdomain, generateSubdomain } from '../services/slug.js';
import { registrationLink } from '../services/eventLink.js';
import { ensureInitialCohort } from '../services/cohortService.js';
import { provisionSsl } from '../services/sslProvisioner.js';

const SUBDOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

const normalizePartners = (arr) => (Array.isArray(arr) ? arr.map((p) => ({ title: p.title || p.name || '', name: p.name || p.title || '', logo: p.logo || '', order: p.order || 0 })) : []);

// A banner link is either a path on the event site ("/register") or a full http(s) URL; anything else is dropped.
function cleanBannerLinks(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((v) => {
    const t = typeof v === 'string' ? v.trim() : '';
    return /^\/(?!\/)\S*$/.test(t) || /^https?:\/\/\S+$/i.test(t) ? t : '';
  });
}

function canAccess(item, username) {
  return item.announcedBy === username || item.assignedMentor === username;
}

function mentorListQuery(username) {
  return { $or: [{ announcedBy: username }, { assignedMentor: username }] };
}

async function uniqueSubdomain(base, Model) {
  let candidate = base;
  let suffix = 2;
  while (await Model.findOne({ subdomain: candidate })) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function formatConference(doc) {
  const json = doc.toJSON ? doc.toJSON() : doc;
  let formattedAddons = Array.isArray(json.globalAddons) ? json.globalAddons : [];
  if (formattedAddons.length === 0 && Array.isArray(json.accommodationFees) && json.accommodationFees.length > 0) {
    formattedAddons = [
      {
        id: 'addon_legacy_acc',
        title: json.globalAddonTitle || 'Accommodation',
        levels: json.accommodationFees
      }
    ];
  }
  return {
    ...json,
    globalAddons: formattedAddons,
    globalAddonTitle: json.globalAddonTitle || (formattedAddons[0]?.title ?? ''),
    accommodationFees: json.accommodationFees || (formattedAddons[0]?.levels ?? []),
    sponsors: json.sponsors || [],
    exhibitors: json.exhibitors || [],
    partners: json.partners || [],
    mediaPartners: json.mediaPartners || [],
    socialLinks: json.socialLinks || {},
    registrationLink: registrationLink(doc),
  };
}

export async function listConferences(req, res) {
  const { role, username } = getUserContext(req);
  try {
    const isSummary = req.query.summary === 'true';

    if (role === 'mentor' && username) {
      const cohortAssignments = await CourseCohort.find({ courseType: 'conference', assignedMentor: username }).lean();
      const parentAssignments = await Conference.find({ assignedMentor: username }).select('_id').lean();
      const parentIdsFromCohorts = cohortAssignments.map(c => c.courseId.toString());
      const parentIdsFromParent = parentAssignments.map(p => p._id.toString());
      const allParentIds = [...new Set([...parentIdsFromCohorts, ...parentIdsFromParent])];

      if (!allParentIds.length) return res.json([]);

      const parents = await Conference.find({ _id: { $in: allParentIds } }).sort({ createdAt: -1, _id: -1 }).lean();
      const parentMap = new Map(parents.map(p => [p._id.toString(), p]));
      const cohortByParent = new Map();
      for (const c of cohortAssignments) {
        const pid = c.courseId.toString();
        if (!cohortByParent.has(pid)) cohortByParent.set(pid, []);
        cohortByParent.get(pid).push(c);
      }

      const mentorNames = await mentorUsernameToNameMap([username]);
      const mentorName = mentorNames.get(username) || username;
      const result = [];

      for (const parent of parents) {
        const pid = parent._id.toString();
        const cohorts = cohortByParent.get(pid);
        const isDirectlyAssigned = parent.assignedMentor === username;
        const parentStatus = parent.date || (parent.eventDate && new Date(parent.eventDate).getTime() < Date.now() ? 'past' : 'upcoming');
        if (cohorts && cohorts.length) {
          for (const cohort of cohorts) {
            const content = cohort.content || {};
            if (isSummary) {
              result.push({
                _id: parent._id,
                eventId: cohort.cohortId || parent.eventId,
                title: content.title || cohort.title || parent.title,
                theme: content.theme || parent.theme,
                day: content.day || parent.day,
                month: content.month || parent.month,
                eventDate: content.startDate || parent.eventDate,
                date: cohort.status || parentStatus,
                location: content.location || parent.location,
                announcedBy: parent.announcedBy,
                assignedMentor: username,
                mentorName,
                subdomain: parent.subdomain,
                slug: parent.slug,
                venue: content.venue || parent.venue,
                visibility: parent.visibility === 'public' ? 'public' : 'private',
                cohortId: cohort._id.toString(),
                cohortCode: cohort.cohortId,
                isCohort: true,
                registrationLink: registrationLink({ ...parent, batchNo: cohort.batchNo, currentCohortId: cohort._id }),
              });
            } else {
              result.push(formatConference({ ...parent, batchNo: cohort.batchNo, currentCohortId: cohort._id }));
            }
          }
          if (isDirectlyAssigned) {
            if (isSummary) {
              result.push({
                _id: parent._id,
                eventId: parent.eventId,
                title: parent.title,
                theme: parent.theme,
                day: parent.day,
                month: parent.month,
                eventDate: parent.eventDate,
                date: parentStatus,
                location: parent.location,
                announcedBy: parent.announcedBy,
                assignedMentor: parent.assignedMentor,
                mentorName: parent.assignedMentor ? mentorName : null,
                subdomain: parent.subdomain,
                slug: parent.slug,
                venue: parent.venue,
                visibility: parent.visibility === 'public' ? 'public' : 'private',
                registrationLink: registrationLink(parent),
              });
            } else {
              result.push(formatConference(parent));
            }
          }
        } else {
          if (isSummary) {
            result.push({
              _id: parent._id,
              eventId: parent.eventId,
              title: parent.title,
              theme: parent.theme,
              day: parent.day,
              month: parent.month,
              eventDate: parent.eventDate,
              date: parentStatus,
              location: parent.location,
              announcedBy: parent.announcedBy,
              assignedMentor: parent.assignedMentor,
              mentorName: parent.assignedMentor ? mentorName : null,
              subdomain: parent.subdomain,
              slug: parent.slug,
              venue: parent.venue,
              visibility: parent.visibility === 'public' ? 'public' : 'private',
              registrationLink: registrationLink(parent),
            });
          } else {
            result.push(formatConference(parent));
          }
        }
      }

      res.json(result);
      return;
    }

    // Requests without a role/username context come from the public user website.
    // Only public conferences are listed there; private ones stay admin/mentor only.
    const isVisitor = !role && !username;
    const query = isVisitor ? { visibility: 'public' } : {};
    const sortQuery = isVisitor ? { eventDate: 1 } : { createdAt: -1, _id: -1 };
    const projection = isSummary
      ? '_id title theme shortTitle visibility day month eventDate location announcedBy assignedMentor subdomain slug eventId venue'
      : '';
    const list = await Conference.find(query).sort(sortQuery).select(projection);
    if (isSummary) {
      const mentorNames = await mentorUsernameToNameMap(list.map(c => c.assignedMentor));
      res.json(list.map(c => {
        const obj = c.toJSON();
        return {
          _id: obj._id, title: obj.title, theme: obj.theme,
          shortTitle: obj.shortTitle || '',
          visibility: obj.visibility === 'public' ? 'public' : 'private',
          day: obj.day, month: obj.month,
          eventDate: obj.eventDate, date: obj.date, location: obj.location,
          announcedBy: obj.announcedBy, assignedMentor: obj.assignedMentor,
          mentorName: obj.assignedMentor ? mentorNames.get(obj.assignedMentor) || obj.assignedMentor : null,
          subdomain: obj.subdomain, slug: obj.slug, eventId: obj.eventId, venue: obj.venue,
          registrationLink: registrationLink(c),
        };
      }));
    } else {
      res.json(list.map(formatConference));
    }
  } catch (error) {
    console.error('Fetch conferences error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

async function mentorUsernameToNameMap(usernames) {
  const unique = [...new Set(usernames.filter(Boolean))];
  if (!unique.length) return new Map();
  const profiles = await MentorProfile.find({ username: { $in: unique } }).select('username fullName');
  return new Map(profiles.map(p => [p.username, p.fullName || p.username]));
}

export async function getConference(req, res) {
  const { id } = req.params;
  try {
    const item = await Conference.findById(id);
    if (!item) {
      return res.status(404).json({ error: 'Conference not found' });
    }
    res.json(formatConference(item));
  } catch (error) {
    console.error('Get conference error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function createConference(req, res) {
  const { role, username } = getUserContext(req);
  const {
    title, description, theme, themeColor, heroThemeColor, day, month, location, eventDate, startDate, endDate, slug,
    startTime, endTime, brochureUrl, bannerUrl, logoUrl, subjectImageUrl, headerBanners, headerBannerLinks, fees, accommodationFees, globalAddonTitle, globalAddons, tracks, organizerContact,
    subdomain, venue, assignedMentor, venueAddress, venueMapUrl, country,
    itinerary, speakers, program, faqs, sponsors, exhibitors, guidelines, scientificProgramUrl, termsAndConditions, venueDetails,
    organizingCommittee, partners, mediaPartners, welcomeBannerTitle, welcomeBannerDescription, socialLinks,
    gtmCode, gaCode, mcCode, metaTitle, metaDescription, pageMetaTitles, pageMeta, shortTitle, visibility
  } = req.body;
  try {
    if (!title) {
      return res.status(400).json({ error: 'Title is required' });
    }

    const baseSubdomain = sanitizeSubdomain(subdomain || generateSubdomain(title));
    if (!SUBDOMAIN_RE.test(baseSubdomain)) {
      return res.status(400).json({ error: 'Subdomain must contain only lowercase letters, numbers, and hyphens' });
    }
    const existingConf = await Conference.findOne({ subdomain: baseSubdomain });
    if (existingConf) {
      return res.status(400).json({
        error: `A conference with subdomain "${baseSubdomain}" already exists. Please choose a different subdomain or create a cohort under the existing conference.`
      });
    }
    const resolvedSubdomain = baseSubdomain;

    const start = startDate ? new Date(startDate) : (eventDate ? new Date(eventDate) : null);
    const end = endDate ? new Date(endDate) : (startDate ? start : null);

    const finalPartners = (partners && partners.length)
      ? normalizePartners(partners)
      : ((sponsors && sponsors.length)
        ? normalizePartners(sponsors)
        : normalizePartners(exhibitors));

    let initialAddons = Array.isArray(globalAddons) ? globalAddons : [];
    if (initialAddons.length === 0 && Array.isArray(accommodationFees) && accommodationFees.length > 0) {
      initialAddons = [
        {
          id: `addon_${Date.now()}`,
          title: globalAddonTitle || 'Accommodation',
          levels: accommodationFees
        }
      ];
    }

    const item = await Conference.create({
      title,
      shortTitle: shortTitle || '',
      visibility: visibility === 'public' ? 'public' : 'private',
      description: description || '',
      theme: theme || '',
      themeColor: themeColor || '',
      heroThemeColor: heroThemeColor || '',
      day: day || '',
      month: month || '',
      location: location || '',
      venue: venue || '',
      venueAddress: venueAddress || '',
      venueMapUrl: venueMapUrl || '',
      country: typeof country === 'string' ? country.trim() : '',
      eventDate: start,
      startDate: start,
      endDate: end,
      subdomain: resolvedSubdomain,
      // Only admins choose the mentor for a conference; a mentor can at most assign themselves.
      assignedMentor: role === 'admin' ? (assignedMentor || null) : (assignedMentor && assignedMentor === username ? username : null),
      slug: slug || generateSlug(title, 'conf'),
      startTime: startTime || '',
      endTime: endTime || '',
      brochureUrl: brochureUrl || '',
      bannerUrl: bannerUrl || '',
      logoUrl: logoUrl || '',
      subjectImageUrl: subjectImageUrl || '',
      headerBanners: Array.isArray(headerBanners) ? headerBanners : [],
      headerBannerLinks: cleanBannerLinks(headerBannerLinks),
      fees: Array.isArray(fees) ? fees : [],
      globalAddonTitle: globalAddonTitle || (initialAddons[0]?.title ?? ''),
      globalAddons: initialAddons,
      accommodationFees: Array.isArray(accommodationFees) ? accommodationFees : (initialAddons[0]?.levels ?? []),
      tracks: Array.isArray(tracks) ? tracks : [],
      organizerContact: organizerContact || {},
      socialLinks: socialLinks || {},
      itinerary: Array.isArray(itinerary) ? itinerary : [],
      speakers: Array.isArray(speakers) ? speakers : [],
      program: Array.isArray(program) ? program : [],
      faqs: Array.isArray(faqs) ? faqs : [],
      partners: Array.isArray(partners) ? normalizePartners(partners) : [],
      sponsors: Array.isArray(sponsors) ? normalizePartners(sponsors) : [],
      exhibitors: Array.isArray(exhibitors) ? normalizePartners(exhibitors) : [],
      mediaPartners: Array.isArray(mediaPartners) ? normalizePartners(mediaPartners) : [],
      guidelines: guidelines || '',
      scientificProgramUrl: scientificProgramUrl || '',
      termsAndConditions: termsAndConditions || '',
      venueDetails: venueDetails || {},
      organizingCommittee: Array.isArray(organizingCommittee) ? organizingCommittee : [],
      welcomeBannerTitle: welcomeBannerTitle || '',
      welcomeBannerDescription: welcomeBannerDescription || '',
      gtmCode: gtmCode || '',
      gaCode: gaCode || '',
      mcCode: mcCode || '',
      metaTitle: metaTitle || '',
      metaDescription: metaDescription || '',
      pageMetaTitles: pageMetaTitles && typeof pageMetaTitles === 'object' ? pageMetaTitles : {},
      pageMeta: pageMeta && typeof pageMeta === 'object' ? pageMeta : {},
      announcedBy: username
    });
    try {
      // Create the first cohort (shell identity only, empty content, not
      // primary). The root subdomain opens the parent content until someone
      // explicitly makes a cohort primary.
      await ensureInitialCohort('conference', item);
    } catch (cohortError) {
      console.error('Initial cohort creation failed for conference', item.eventId, cohortError);
    }
    provisionSsl(resolvedSubdomain);
    res.status(201).json(formatConference(item));
  } catch (error) {
    console.error('Create conference error:', error);
    if (error && error.code === 11000) {
      if (error.keyPattern && error.keyPattern.subdomain) {
        return res.status(400).json({
          error: 'A conference with this subdomain already exists. Please choose a different subdomain or create a cohort under the existing conference.'
        });
      }
    }
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function updateConference(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  let body = req.body || {};
  if (role === 'mentor') {
    // Mentors may not change title, subdomain, start/end dates, or venue.
    const { title: _t, subdomain: _sd, startDate: _sD, endDate: _eD, eventDate: _eDt, venue: _v, venueAddress: _vA, venueMapUrl: _vM, location: _loc, visibility: _vis, ...mentorBody } = body;
    body = mentorBody;
  }
  const {
    title, description, theme, themeColor, heroThemeColor, day, month, location, eventDate, startDate, endDate, slug,
    startTime, endTime, brochureUrl, bannerUrl, logoUrl, subjectImageUrl, headerBanners, headerBannerLinks, fees, accommodationFees, globalAddonTitle, globalAddons, tracks, organizerContact,
    subdomain, venue, assignedMentor, venueAddress, venueMapUrl, country,
    itinerary, speakers, program, faqs, sponsors, exhibitors, guidelines, scientificProgramUrl, termsAndConditions, venueDetails,
    organizingCommittee, partners, mediaPartners, welcomeBannerTitle, welcomeBannerDescription, socialLinks,
    gtmCode, gaCode, mcCode, metaTitle, metaDescription, pageMetaTitles, pageMeta, shortTitle, visibility
  } = body;
  try {
    const item = await Conference.findById(id);
    if (!item) {
      return res.status(404).json({ error: 'Conference not found' });
    }
    if (role === 'mentor' && !canAccess(item, username)) {
      return res.status(403).json({ error: 'Forbidden: Cannot edit another user\'s conference' });
    }
    // Keep venue identity + dates locked for mentors even inside venueDetails payload.
    let effectiveVenueDetails = venueDetails;
    if (role === 'mentor' && venueDetails && typeof venueDetails === 'object') {
      const existing = item.venueDetails || {};
      effectiveVenueDetails = {
        ...venueDetails,
        startDate: existing.startDate,
        endDate: existing.endDate,
        name: existing.name,
        venueId: existing.venueId,
        address: existing.address,
        locationUrl: existing.locationUrl,
      };
    }

    item.title = title ?? item.title;
    if (shortTitle !== undefined) item.shortTitle = shortTitle ?? '';
    if (visibility !== undefined) item.visibility = visibility === 'public' ? 'public' : 'private';
    item.description = description ?? item.description;
    item.theme = theme ?? item.theme;
    if (themeColor !== undefined) item.themeColor = themeColor;
    if (heroThemeColor !== undefined) item.heroThemeColor = heroThemeColor;
    item.day = day ?? item.day;
    item.month = month ?? item.month;
    item.location = location ?? item.location;
    if (venue !== undefined) item.venue = venue;
    if (venueAddress !== undefined) item.venueAddress = venueAddress;
    if (venueMapUrl !== undefined) item.venueMapUrl = venueMapUrl;
    const safeDate = (v) => (v && v !== '' ? new Date(v) : null);
    if (startDate !== undefined) {
      const d = safeDate(startDate);
      item.startDate = d;
      item.eventDate = d || item.eventDate;
    }
    if (eventDate !== undefined) {
      const d = safeDate(eventDate);
      if (d) item.eventDate = d;
    }
    if (endDate !== undefined) item.endDate = safeDate(endDate);
    if (subdomain !== undefined) {
      const cleaned = sanitizeSubdomain(subdomain);
      if (!SUBDOMAIN_RE.test(cleaned)) {
        return res.status(400).json({ error: 'Subdomain must contain only lowercase letters, numbers, and hyphens' });
      }
      if (cleaned !== item.subdomain) {
        const existingConf = await Conference.findOne({ subdomain: cleaned, _id: { $ne: item._id } });
        if (existingConf) {
          return res.status(400).json({
            error: `A conference with subdomain "${cleaned}" already exists. Please choose a different subdomain or create a cohort under the existing conference.`
          });
        }
        item.subdomain = cleaned;
      }
    }
    if (country !== undefined) item.country = typeof country === 'string' ? country.trim() : '';
    if (assignedMentor !== undefined) {
      if (role !== 'admin' && (assignedMentor || null) !== (item.assignedMentor || null)) {
        return res.status(403).json({ error: 'Forbidden: Only administrators can change the assigned mentor' });
      }
      item.assignedMentor = assignedMentor || null;
    }
    if (slug !== undefined && slug !== null && slug !== '') item.slug = slug;
    if (startTime !== undefined) item.startTime = startTime;
    if (endTime !== undefined) item.endTime = endTime;
    if (brochureUrl !== undefined) item.brochureUrl = brochureUrl;
    if (bannerUrl !== undefined) item.bannerUrl = bannerUrl;
    if (logoUrl !== undefined) item.logoUrl = logoUrl;
    if (subjectImageUrl !== undefined) item.subjectImageUrl = subjectImageUrl;
    if (headerBanners !== undefined) item.headerBanners = Array.isArray(headerBanners) ? headerBanners : [];
    if (headerBannerLinks !== undefined) item.headerBannerLinks = cleanBannerLinks(headerBannerLinks);
    if (fees !== undefined) { item.fees = Array.isArray(fees) ? fees : []; item.markModified('fees'); }
    if (globalAddons !== undefined) {
      item.globalAddons = Array.isArray(globalAddons) ? globalAddons : [];
      item.markModified('globalAddons');
      if (item.globalAddons.length > 0) {
        if (!globalAddonTitle) item.globalAddonTitle = item.globalAddons[0]?.title || '';
        if (accommodationFees === undefined) {
          item.accommodationFees = item.globalAddons[0]?.levels || [];
          item.markModified('accommodationFees');
        }
      }
    }
    if (globalAddonTitle !== undefined) item.globalAddonTitle = globalAddonTitle;
    if (accommodationFees !== undefined) { item.accommodationFees = Array.isArray(accommodationFees) ? accommodationFees : []; item.markModified('accommodationFees'); }
    if (tracks !== undefined) item.tracks = Array.isArray(tracks) ? tracks : [];
    if (organizerContact !== undefined) { item.organizerContact = organizerContact; item.markModified('organizerContact'); }
    if (socialLinks !== undefined) { item.socialLinks = socialLinks; item.markModified('socialLinks'); }
    if (welcomeBannerTitle !== undefined) item.welcomeBannerTitle = welcomeBannerTitle;
    if (welcomeBannerDescription !== undefined) item.welcomeBannerDescription = welcomeBannerDescription;
    if (gtmCode !== undefined) item.gtmCode = gtmCode;
    if (gaCode !== undefined) item.gaCode = gaCode;
    if (mcCode !== undefined) item.mcCode = mcCode;
    if (metaTitle !== undefined) item.metaTitle = metaTitle;
    if (metaDescription !== undefined) item.metaDescription = metaDescription;
    if (pageMetaTitles !== undefined) { item.pageMetaTitles = pageMetaTitles && typeof pageMetaTitles === 'object' ? pageMetaTitles : {}; item.markModified('pageMetaTitles'); }
    if (pageMeta !== undefined) { item.pageMeta = pageMeta && typeof pageMeta === 'object' ? pageMeta : {}; item.markModified('pageMeta'); }
    if (itinerary !== undefined) item.itinerary = Array.isArray(itinerary) ? itinerary : [];
    if (speakers !== undefined) item.speakers = Array.isArray(speakers) ? speakers : [];
    if (program !== undefined) item.program = Array.isArray(program) ? program : [];
    if (faqs !== undefined) item.faqs = Array.isArray(faqs) ? faqs : [];
    if (partners !== undefined) {
      item.partners = normalizePartners(partners);
    }
    if (sponsors !== undefined) {
      item.sponsors = normalizePartners(sponsors);
    }
    if (exhibitors !== undefined) {
      item.exhibitors = normalizePartners(exhibitors);
    }
    if (mediaPartners !== undefined) {
      item.mediaPartners = Array.isArray(mediaPartners) ? normalizePartners(mediaPartners) : [];
    }
    if (guidelines !== undefined) item.guidelines = guidelines || '';
    if (scientificProgramUrl !== undefined) item.scientificProgramUrl = scientificProgramUrl || '';
    if (termsAndConditions !== undefined) item.termsAndConditions = termsAndConditions || '';
    if (effectiveVenueDetails !== undefined) {
      item.venueDetails = effectiveVenueDetails || {};
      item.markModified('venueDetails');
    }
    if (organizingCommittee !== undefined) {
      item.organizingCommittee = Array.isArray(organizingCommittee) ? organizingCommittee : [];
      item.markModified('organizingCommittee');
    }

    await item.save();
    res.json(formatConference(item));
  } catch (error) {
    console.error('Update conference error:', error.message);
    console.error('Error stack:', error.stack);
    if (error && error.code === 11000) {
      if (error.keyPattern && error.keyPattern.subdomain) {
        return res.status(400).json({
          error: 'A conference with this subdomain already exists. Please choose a different subdomain or create a cohort under the existing conference.'
        });
      }
    }
    if (error.name === 'ValidationError') {
      console.error('Validation errors:', error.errors);
    }
    res.status(500).json({ error: 'Internal server error', details: error.message });
  }
}

export async function assignConferenceMentor(req, res) {
  const { id } = req.params;
  const { assignedMentor } = req.body;
  try {
    const item = await Conference.findById(id);
    if (!item) {
      return res.status(404).json({ error: 'Conference not found' });
    }
    item.assignedMentor = assignedMentor || null;
    await item.save();
    res.json({ ...item.toJSON(), registrationLink: registrationLink(item) });
  } catch (error) {
    console.error('Assign conference mentor error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function deleteConference(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  try {
    const item = await Conference.findById(id);
    if (!item) {
      return res.status(404).json({ error: 'Conference not found' });
    }
    if (role === 'mentor' && !canAccess(item, username)) {
      return res.status(403).json({ error: 'Forbidden: Cannot delete another user\'s conference' });
    }
    await Conference.findByIdAndDelete(id);
    await CourseCohort.deleteMany({ courseType: 'conference', courseId: id });
    await Registration.deleteMany({ eventId: { $in: [id, item.eventId] } });
    await Order.deleteMany({ eventId: { $in: [id, item.eventId] } });
    await Abstract.deleteMany({ eventId: { $in: [id, item.eventId] } });
    await Contact.deleteMany({ eventId: { $in: [id, item.eventId] } });
    // Chat records store the conference id as a string - drop them too so the
    // admin chat list does not keep sessions pointing at a deleted conference.
    const chatKeys = [String(id), item.eventId].filter(Boolean);
    const orphanSessions = await ChatSession.find({
      $or: [{ conferenceId: { $in: chatKeys } }, { eventId: { $in: chatKeys } }],
    }).select('_id');
    if (orphanSessions.length) {
      const sessionIds = orphanSessions.map((s) => s._id);
      await ChatMessage.deleteMany({
        $or: [{ sessionId: { $in: sessionIds } }, { conferenceId: { $in: chatKeys } }],
      });
      await ChatSession.deleteMany({ _id: { $in: sessionIds } });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Delete conference error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

function conferenceAccessGuard(event, role, username) {
  if (!event) return { error: 'Conference not found', status: 404 };
  if (role === 'mentor' && !canAccess(event, username)) {
    return { error: 'Forbidden: Cannot view another user\'s conference data', status: 403 };
  }
  return null;
}

async function loadParticipants(id, kind = 'conference', cohortId = null) {
  const q = { eventId: id, eventType: kind };
  if (cohortId) q.cohortId = cohortId;
  return Registration.find(q).sort({ createdAt: -1 });
}

async function loadPayments(id, kind = 'conference', cohortId = null) {
  const q = { eventId: id, eventType: kind };
  if (cohortId) q.cohortId = cohortId;
  return Order.find(q).sort({ createdAt: -1 });
}

function paymentStats(payments) {
  const paid = payments.filter(p => p.status === 'paid');
  const pending = payments.filter(p => p.status === 'pending');
  const failed = payments.filter(p => p.status === 'failed');
  const revenuePaise = paid.reduce((sum, p) => sum + (p.amount || 0), 0);

  // Group by currency (USD, EUR, GBP only)
  const defaultCurrencies = ['USD', 'EUR', 'GBP'];
  const currencyMap = {};

  defaultCurrencies.forEach(cur => {
    currencyMap[cur] = {
      currency: cur,
      totalCount: 0,
      paidCount: 0,
      pendingCount: 0,
      failedCount: 0,
      totalAmount: 0,
      paidAmount: 0,
      pendingAmount: 0,
      failedAmount: 0,
    };
  });

  payments.forEach(p => {
    let cur = (p.originalCurrency || p.currency || 'USD').toUpperCase();
    if (cur === 'INR') cur = 'USD'; // Normalize any legacy INR to USD
    if (!currencyMap[cur]) {
      currencyMap[cur] = {
        currency: cur,
        totalCount: 0,
        paidCount: 0,
        pendingCount: 0,
        failedCount: 0,
        totalAmount: 0,
        paidAmount: 0,
        pendingAmount: 0,
        failedAmount: 0,
      };
    }

    const amtInSubunit = p.amount != null ? p.amount : (p.originalAmount != null ? p.originalAmount : 0);
    const amt = amtInSubunit / 100;

    currencyMap[cur].totalCount += 1;
    currencyMap[cur].totalAmount += amt;

    if (p.status === 'paid') {
      currencyMap[cur].paidCount += 1;
      currencyMap[cur].paidAmount += amt;
    } else if (p.status === 'pending') {
      currencyMap[cur].pendingCount += 1;
      currencyMap[cur].pendingAmount += amt;
    } else if (p.status === 'failed') {
      currencyMap[cur].failedCount += 1;
      currencyMap[cur].failedAmount += amt;
    }
  });

  // Only return default supported currencies (USD, EUR, GBP) plus any valid international ones
  const byCurrency = Object.values(currencyMap).filter(c => c.currency !== 'INR');

  return {
    totalPayments: payments.length,
    paidCount: paid.length,
    pendingCount: pending.length,
    failedCount: failed.length,
    revenuePaise,
    revenue: (revenuePaise / 100).toFixed(2),
    byCurrency,
  };
}

// Per-event dashboard stats (counts only)
export async function getConferenceDashboard(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  const { cohortId } = req.query;
  try {
    const event = await Conference.findById(id).select('title eventId assignedMentor announcedBy');
    const guard = conferenceAccessGuard(event, role, username);
    if (guard) return res.status(guard.status).json({ error: guard.error });
    const [participants, payments] = await Promise.all([
      loadParticipants(id, 'conference', cohortId),
      loadPayments(id, 'conference', cohortId),
    ]);
    res.json({
      eventId: id,
      title: event.title,
      stats: { totalParticipants: participants.length, ...paymentStats(payments) },
    });
  } catch (error) {
    console.error('Get conference dashboard error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Per-event participants registered for this conference
export async function getConferenceParticipants(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  const { cohortId } = req.query;
  try {
    const event = await Conference.findById(id).select('title eventId assignedMentor announcedBy');
    const guard = conferenceAccessGuard(event, role, username);
    if (guard) return res.status(guard.status).json({ error: guard.error });
    const participants = await loadParticipants(id, 'conference', cohortId);
    res.json({ eventId: id, participants });
  } catch (error) {
    console.error('Get conference participants error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Per-event payments for this conference
export async function getConferencePayments(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  const { cohortId } = req.query;
  try {
    const event = await Conference.findById(id).select('title eventId assignedMentor announcedBy');
    const guard = conferenceAccessGuard(event, role, username);
    if (guard) return res.status(guard.status).json({ error: guard.error });
    const payments = await loadPayments(id, 'conference', cohortId);
    res.json({ eventId: id, stats: paymentStats(payments), payments });
  } catch (error) {
    console.error('Get conference payments error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Abstracts submitted against this conference
export async function getConferenceAbstracts(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  const { cohortId } = req.query;
  try {
    const event = await Conference.findById(id);
    if (!event) return res.status(404).json({ error: 'Conference not found' });
    if (role === 'mentor' && !canAccess(event, username)) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another user\'s conference abstracts' });
    }
    const q = { eventId: id, eventType: 'conference' };
    if (cohortId) q.cohortId = cohortId;
    const list = await Abstract.find(q).sort({ createdAt: -1 });
    res.json(list);
  } catch (error) {
    console.error('Get conference abstracts error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Enquiries received for this conference
export async function getConferenceEnquiries(req, res) {
  const { role, username } = getUserContext(req);
  const { id } = req.params;
  const { cohortId } = req.query;
  try {
    const event = await Conference.findById(id);
    if (!event) return res.status(404).json({ error: 'Conference not found' });
    if (role === 'mentor' && !canAccess(event, username)) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another user\'s conference enquiries' });
    }
    const q = { eventId: id, eventType: 'conference' };
    if (cohortId) q.cohortId = cohortId;
    const list = await Contact.find(q).sort({ createdAt: -1 });
    res.json(list);
  } catch (error) {
    console.error('Get conference enquiries error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
