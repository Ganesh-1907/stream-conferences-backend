// Regression tests for conferences and cohorts: create / read / update / delete, the cascading
// delete, mentor access rules, the per-conference dashboards, the dashboard statistics (counts and
// aggregations), the sponsor aggregation and the microsite resolver. Pinned on the current
// behaviour so a database-library upgrade cannot change it silently.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../models/User.js';
import { Conference } from '../models/Conference.js';
import { CourseCohort } from '../models/CourseCohort.js';
import { Registration } from '../models/Registration.js';
import { Order } from '../models/Order.js';
import { Abstract } from '../models/Abstract.js';
import { Contact } from '../models/Contact.js';
import { ChatSession } from '../models/ChatSession.js';
import { ChatMessage } from '../models/ChatMessage.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const DAY = 86400000;
const MISSING_ID = '64b64b64b64b64b64b64b64b';
const MENTOR = 'conf.mentor@test.dev';
const STRANGER = 'conf.stranger@test.dev';

describe('conferences and cohorts', () => {
  let srv;
  let admin;
  let mentor;
  let stranger;
  let conf; // the fully-populated conference
  let conf2; // created by a mentor
  const eventDate = new Date(Date.now() + 90 * DAY).toISOString();
  const endDate = new Date(Date.now() + 92 * DAY).toISOString();

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    await User.create({ username: MENTOR, email: MENTOR, password: 'MentorPass#1', role: 'mentor', name: 'Conf Mentor' });
    await User.create({ username: STRANGER, email: STRANGER, password: 'MentorPass#1', role: 'mentor' });
    admin = await srv.login('admin', ADMIN_PASSWORD);
    mentor = await srv.login(MENTOR, 'MentorPass#1');
    stranger = await srv.login(STRANGER, 'MentorPass#1');
  });
  after(async () => { await srv.stop(); });

  test('create: stores every section, assigns id and slug, and creates the initial cohort', async () => {
    const body = {
      title: 'Alpha Summit 2027',
      description: 'About alpha',
      eventDate,
      endDate,
      visibility: 'public',
      subdomain: 'alpha-summit',
      fees: [{ type: 'Delegate', dateLabel: 'Early', usd: 100, gbp: 80, eur: 90 }],
      accommodationFees: [{ label: 'Single', usd: 50 }],
      speakers: [{ name: 'Dr. A', isKeynote: true }],
      program: [{ dayNumber: 1, title: 'Day 1', sessions: [{ time: '09:00', title: 'Opening' }] }],
      faqs: [{ question: 'Q?', answer: 'A.' }],
      tracks: [{ title: 'Track 1', referenceLinks: [{ label: 'x', url: 'https://x.test' }] }],
      sponsors: [{ name: 'Acme', logo: '/l.png' }],
      partners: [{ name: 'P1' }],
      mediaPartners: [{ title: 'MP' }],
      headerBanners: ['/a.png', '/b.png'],
      headerBannerLinks: ['/register', 'javascript:alert(1)'],
      organizerContact: { name: 'Org', email: 'o@x.test' },
      socialLinks: { facebook: 'https://fb.test/x' },
      venueDetails: {
        name: 'Hall', address: 'Street', importantDates: [{ label: 'Deadline', date: '2027-01-01T00:00:00.000Z' }],
        cityAttractions: [{ name: 'Park' }]
      },
      organizingCommittee: [{ name: 'Chair' }],
      pageMeta: { home: { title: 'Home' } },
      pageMetaTitles: { home: 'Home page' },
      gtmCode: 'GTM-1',
      metaTitle: 'MT'
    };
    assert.equal((await srv.api('POST', '/api/conferences', { json: body })).status, 401);
    assert.deepEqual((await srv.api('POST', '/api/conferences', { token: admin, json: { description: 'no title' } })).data, { error: 'Title is required' });

    const res = await srv.api('POST', '/api/conferences', { token: admin, json: body });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    conf = res.data;
    assert.match(conf.eventId, /^SCC\d{5}$/);
    assert.match(conf.slug, /^alpha-summit-2027-[a-z0-9]+$/);
    assert.equal(conf.subdomain, 'alpha-summit');
    assert.equal(conf.visibility, 'public');
    assert.equal(conf.announcedBy, 'admin');
    assert.equal(conf.assignedMentor, null);
    assert.equal(conf.date, 'upcoming', 'the status virtual is computed from the date');
    assert.equal(conf.id, conf._id, 'toJSON exposes the id virtual');
    assert.equal(new Date(conf.eventDate).toISOString(), eventDate);
    assert.equal(new Date(conf.startDate).toISOString(), eventDate);
    assert.equal(new Date(conf.endDate).toISOString(), endDate);
    assert.deepEqual(conf.fees, body.fees);
    assert.equal(conf.globalAddons.length, 1);
    assert.equal(conf.globalAddons[0].title, 'Accommodation');
    assert.deepEqual(conf.globalAddons[0].levels, body.accommodationFees);
    assert.equal(conf.globalAddonTitle, 'Accommodation');
    assert.deepEqual(conf.accommodationFees, body.accommodationFees);
    assert.equal(conf.speakers[0].name, 'Dr. A');
    assert.equal(conf.speakers[0].isKeynote, true);
    assert.equal(conf.speakers[0].category, 'speaker');
    assert.ok(conf.speakers[0]._id);
    assert.equal(conf.program[0].sessions[0].title, 'Opening');
    assert.equal(conf.program[0].sessions[0].type, 'session');
    assert.equal(conf.faqs[0].category, 'general');
    assert.equal(conf.tracks[0].referenceLinks[0].url, 'https://x.test');
    assert.deepEqual(conf.sponsors.map(({ title, name, logo, order }) => ({ title, name, logo, order })), [{ title: 'Acme', name: 'Acme', logo: '/l.png', order: 0 }]);
    assert.deepEqual(conf.partners.map(({ title, name }) => ({ title, name })), [{ title: 'P1', name: 'P1' }]);
    assert.deepEqual(conf.mediaPartners.map(({ title, name }) => ({ title, name })), [{ title: 'MP', name: 'MP' }]);
    assert.deepEqual(conf.headerBannerLinks, ['/register', '']);
    assert.equal(conf.organizerContact.name, 'Org');
    assert.equal(conf.socialLinks.facebook, 'https://fb.test/x');
    assert.equal(conf.socialLinks.youtube, '');
    assert.equal(conf.venueDetails.name, 'Hall');
    assert.equal(conf.venueDetails.importantDates[0].label, 'Deadline');
    assert.equal(new Date(conf.venueDetails.importantDates[0].date).toISOString(), '2027-01-01T00:00:00.000Z');
    assert.equal(conf.venueDetails.cityAttractions[0].name, 'Park');
    assert.equal(conf.organizingCommittee[0].name, 'Chair');
    assert.deepEqual(conf.pageMeta, { home: { title: 'Home' } });
    assert.deepEqual(conf.pageMetaTitles, { home: 'Home page' });
    assert.equal(conf.gtmCode, 'GTM-1');
    assert.equal(typeof conf.registrationLink, 'string');

    const stored = await Conference.findById(conf._id).lean();
    assert.ok(stored.eventDate instanceof Date);
    assert.deepEqual(stored.fees, body.fees);
    assert.equal(stored.currentCohortId, null);
    assert.equal(stored.itinerary, undefined, 'unknown fields are not stored');

    const cohorts = await srv.api('GET', `/api/conferences/${conf._id}/cohorts`);
    assert.equal(cohorts.status, 200);
    assert.equal(cohorts.data.length, 1);
    const initial = cohorts.data[0];
    assert.equal(initial.batchNo, 1);
    assert.equal(initial.cohortId, `${conf.eventId}-1`);
    assert.equal(initial.courseType, 'conference');
    assert.equal(initial.courseId, conf._id);
    assert.equal(initial.isCurrent, false);
    assert.equal(initial.title, 'Alpha Summit 2027');
    assert.equal(initial.status, 'upcoming');
    assert.equal(initial.year, new Date(eventDate).getFullYear());
    assert.deepEqual(initial.content, {});
    assert.equal(initial.assignedMentor, null);
  });

  test('create: duplicate subdomains are refused, ids count up, and mentors can only assign themselves', async () => {
    const dup = await srv.api('POST', '/api/conferences', { token: admin, json: { title: 'Another', subdomain: 'alpha-summit' } });
    assert.equal(dup.status, 400);
    assert.match(dup.data.error, /already exists/);

    const m1 = await srv.api('POST', '/api/conferences', {
      token: mentor, json: { title: 'Beta Forum', assignedMentor: STRANGER, eventDate: new Date(Date.now() - 30 * DAY).toISOString() }
    });
    assert.equal(m1.status, 201, JSON.stringify(m1.data));
    conf2 = m1.data;
    assert.equal(conf2.subdomain, 'beta-forum', 'the subdomain is derived from the title');
    assert.equal(conf2.visibility, 'private');
    assert.equal(conf2.assignedMentor, null, 'a mentor cannot assign someone else');
    assert.equal(conf2.announcedBy, MENTOR);
    assert.equal(conf2.date, 'past');
    assert.equal(Number(conf2.eventId.slice(3)), Number(conf.eventId.slice(3)) + 1);

    const m2 = await srv.api('POST', '/api/conferences', { token: mentor, json: { title: 'Gamma Meet', assignedMentor: MENTOR } });
    assert.equal(m2.data.assignedMentor, MENTOR);
    assert.equal(m2.data.date, 'upcoming', 'no date at all counts as upcoming');
  });

  test('reads: the public list only shows public conferences; staff see all; summaries and single reads work', async () => {
    const pub = await srv.api('GET', '/api/conferences');
    assert.equal(pub.status, 200);
    assert.deepEqual(pub.data.map((c) => c.title), ['Alpha Summit 2027']);
    assert.ok(pub.data[0].registrationLink.length > 0);

    const all = await srv.api('GET', '/api/conferences', { token: admin });
    assert.deepEqual(all.data.map((c) => c.title), ['Gamma Meet', 'Beta Forum', 'Alpha Summit 2027'], 'newest first for staff');

    const summary = await srv.api('GET', '/api/conferences?summary=true', { token: admin });
    assert.equal(summary.status, 200);
    const alpha = summary.data.find((c) => c.title === 'Alpha Summit 2027');
    assert.deepEqual(Object.keys(alpha).sort(), [
      '_id', 'announcedBy', 'assignedMentor', 'date', 'day', 'eventDate', 'eventId', 'location', 'mentorName', 'month', 'registrationLink',
      'shortTitle', 'slug', 'subdomain', 'theme', 'title', 'venue', 'visibility'
    ].sort());
    assert.equal(alpha.date, 'upcoming');
    assert.equal(alpha.visibility, 'public');
    assert.equal(alpha.mentorName, null);
    const gamma = summary.data.find((c) => c.title === 'Gamma Meet');
    assert.equal(gamma.assignedMentor, MENTOR);
    assert.equal(gamma.mentorName, MENTOR, 'without a mentor profile the username is shown');

    const one = await srv.api('GET', `/api/conferences/${conf._id}`);
    assert.equal(one.status, 200);
    assert.equal(one.data.title, 'Alpha Summit 2027');
    assert.equal(one.data.eventId, conf.eventId);
    assert.equal((await srv.api('GET', `/api/conferences/${MISSING_ID}`)).status, 404);
    assert.equal((await srv.api('GET', '/api/conferences/not-an-id')).status, 500, 'a malformed id is a cast error (unchanged behaviour)');
  });

  test('mentors see only conferences assigned to them (directly or through a cohort)', async () => {
    // Gamma Meet was assigned to its creator, so its initial cohort is assigned to them too:
    // the list shows the cohort entry and the parent entry.
    const mine = await srv.api('GET', '/api/conferences', { token: mentor });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.data.map((c) => c.title), ['Gamma Meet', 'Gamma Meet']);
    assert.deepEqual((await srv.api('GET', '/api/conferences', { token: stranger })).data, []);

    const summary = await srv.api('GET', '/api/conferences?summary=true', { token: mentor });
    assert.equal(summary.data.length, 2);
    assert.deepEqual(summary.data.map((c) => Boolean(c.isCohort)).sort(), [false, true]);
    assert.ok(summary.data.every((c) => c.assignedMentor === MENTOR && c.mentorName === MENTOR));
    const cohortEntry = summary.data.find((c) => c.isCohort);
    assert.match(cohortEntry.cohortCode, /^SCC\d{5}-1$/);
    assert.equal(cohortEntry.cohortId.length, 24);
  });

  test('assign: admins only; an assigned mentor then sees the conference and may edit it', async () => {
    assert.equal((await srv.api('PUT', `/api/conferences/${conf._id}/assign`, { token: mentor, json: { assignedMentor: MENTOR } })).status, 403);
    assert.equal((await srv.api('PUT', `/api/conferences/${MISSING_ID}/assign`, { token: admin, json: { assignedMentor: MENTOR } })).status, 404);
    const assigned = await srv.api('PUT', `/api/conferences/${conf._id}/assign`, { token: admin, json: { assignedMentor: MENTOR } });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
    assert.equal(assigned.data.assignedMentor, MENTOR);
    assert.equal(typeof assigned.data.registrationLink, 'string');

    const mine = await srv.api('GET', '/api/conferences', { token: mentor });
    assert.deepEqual(mine.data.map((c) => c.title).sort(), ['Alpha Summit 2027', 'Gamma Meet', 'Gamma Meet']);

    const unassigned = await srv.api('PUT', `/api/conferences/${conf._id}/assign`, { token: admin, json: { assignedMentor: '' } });
    assert.equal(unassigned.data.assignedMentor, null);
    // restore for the following tests
    await srv.api('PUT', `/api/conferences/${conf._id}/assign`, { token: admin, json: { assignedMentor: MENTOR } });
  });

  test('update: admin changes stick (incl. Mixed and nested fields); mentor limits and access rules hold', async () => {
    assert.equal((await srv.api('PUT', `/api/conferences/${conf._id}`, { json: { title: 'x' } })).status, 401);
    assert.equal((await srv.api('PUT', `/api/conferences/${MISSING_ID}`, { token: admin, json: { title: 'x' } })).status, 404);

    const newDate = new Date(Date.now() + 120 * DAY).toISOString();
    const updated = await srv.api('PUT', `/api/conferences/${conf._id}`, {
      token: admin,
      json: {
        title: 'Alpha Summit 2027 (updated)',
        description: 'Changed',
        startDate: newDate,
        fees: [{ type: 'Student', usd: 40, gbp: 30, eur: 35 }, { type: 'Delegate', usd: 120 }],
        globalAddons: [{ id: 'a1', title: 'Gala', levels: [{ label: 'Dinner', usd: 25 }] }],
        partners: [{ name: 'P2', logo: '/p2.png' }],
        sponsors: [],
        tracks: [{ title: 'Track A' }, { title: 'Track B' }],
        speakers: [{ name: 'Dr. B' }],
        faqs: [],
        organizerContact: { name: 'Org 2', phone: '123' },
        socialLinks: { twitter: 'https://t.test/x' },
        pageMeta: { about: { title: 'About' } },
        venueDetails: { name: 'New Hall', importantDates: [{ label: 'Camera ready', date: '2027-02-01T00:00:00.000Z' }] },
        organizingCommittee: [{ name: 'Chair 2' }, { name: 'Member' }],
        subdomain: 'Alpha Summit Two',
        visibility: 'private',
        headerBannerLinks: ['https://example.test/x', 'nonsense']
      }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    const u = updated.data;
    assert.equal(u.title, 'Alpha Summit 2027 (updated)');
    assert.equal(u.description, 'Changed');
    assert.equal(u.eventId, conf.eventId, 'the id never changes');
    assert.equal(new Date(u.startDate).toISOString(), newDate);
    assert.equal(new Date(u.eventDate).toISOString(), newDate, 'eventDate follows startDate');
    assert.deepEqual(u.fees, [{ type: 'Student', usd: 40, gbp: 30, eur: 35 }, { type: 'Delegate', usd: 120 }]);
    assert.equal(u.globalAddons[0].title, 'Gala');
    assert.equal(u.globalAddonTitle, 'Gala');
    assert.deepEqual(u.accommodationFees, [{ label: 'Dinner', usd: 25 }], 'accommodation levels follow the first add-on');
    assert.deepEqual(u.partners.map((p) => p.name), ['P2']);
    assert.deepEqual(u.sponsors, []);
    assert.deepEqual(u.tracks.map((t) => t.title), ['Track A', 'Track B']);
    assert.deepEqual(u.speakers.map((s) => s.name), ['Dr. B']);
    assert.equal(u.organizerContact.name, 'Org 2');
    assert.equal(u.socialLinks.twitter, 'https://t.test/x');
    assert.deepEqual(u.pageMeta, { about: { title: 'About' } });
    assert.equal(u.venueDetails.name, 'New Hall');
    assert.deepEqual(u.organizingCommittee.map((m) => m.name), ['Chair 2', 'Member']);
    assert.equal(u.subdomain, 'alpha-summit-two', 'subdomains are sanitised');
    assert.equal(u.visibility, 'private');
    assert.deepEqual(u.headerBannerLinks, ['https://example.test/x', '']);

    // What is stored is what is returned.
    const reread = await srv.api('GET', `/api/conferences/${conf._id}`);
    assert.equal(reread.data.title, 'Alpha Summit 2027 (updated)');
    assert.deepEqual(reread.data.fees, u.fees);
    assert.deepEqual(reread.data.pageMeta, u.pageMeta);
    assert.equal(reread.data.venueDetails.importantDates[0].label, 'Camera ready');

    // Subdomain collisions are refused.
    const clash = await srv.api('PUT', `/api/conferences/${conf._id}`, { token: admin, json: { subdomain: 'beta-forum' } });
    assert.equal(clash.status, 400);
    assert.match(clash.data.error, /already exists/);

    // An assigned mentor can edit content but not the locked fields; only admins may reassign.
    const byMentor = await srv.api('PUT', `/api/conferences/${conf._id}`, { token: mentor, json: { title: 'Hijack', description: 'Mentor text', subdomain: 'hijack' } });
    assert.equal(byMentor.status, 200, JSON.stringify(byMentor.data));
    assert.equal(byMentor.data.title, 'Alpha Summit 2027 (updated)', 'title is locked for mentors');
    assert.equal(byMentor.data.subdomain, 'alpha-summit-two');
    assert.equal(byMentor.data.description, 'Mentor text');
    assert.equal((await srv.api('PUT', `/api/conferences/${conf._id}`, { token: mentor, json: { assignedMentor: STRANGER } })).status, 403);
    assert.equal((await srv.api('PUT', `/api/conferences/${conf._id}`, { token: stranger, json: { description: 'nope' } })).status, 403);
    assert.equal((await srv.api('PUT', `/api/conferences/${conf._id}`, { token: admin, json: { assignedMentor: STRANGER } })).data.assignedMentor, STRANGER);
    await srv.api('PUT', `/api/conferences/${conf._id}`, { token: admin, json: { assignedMentor: MENTOR, visibility: 'public', subdomain: 'alpha-summit' } });
  });

  test('cohorts: create (batch numbering, content keys, subdomain rules), read, update, primary toggling and delete', async () => {
    const list0 = (await srv.api('GET', `/api/conferences/${conf._id}/cohorts`)).data;
    const initial = list0[0];
    const year = initial.year;

    assert.equal((await srv.api('POST', `/api/conferences/${conf._id}/cohorts`, { json: { year } })).status, 401);
    assert.equal((await srv.api('POST', `/api/conferences/${MISSING_ID}/cohorts`, { token: admin, json: { year } })).status, 404);

    const c2 = await srv.api('POST', `/api/conferences/${conf._id}/cohorts`, {
      token: admin,
      json: {
        year, title: 'Spring batch', startDate: eventDate, endDate, status: 'active', subdomain: 'alpha-spring',
        description: 'cohort text', fees: [{ type: 'Delegate', usd: 99 }], content: { theme: 'from content' }
      }
    });
    assert.equal(c2.status, 201, JSON.stringify(c2.data));
    assert.equal(c2.data.batchNo, 2, 'the next free batch number in that year');
    assert.equal(c2.data.cohortId, `${conf.eventId}-2`);
    assert.equal(c2.data.title, 'Spring batch');
    assert.equal(c2.data.status, 'active');
    assert.equal(c2.data.subdomain, 'alpha-spring');
    assert.equal(c2.data.isCurrent, false);
    assert.equal(c2.data.content.description, 'cohort text');
    assert.equal(c2.data.content.theme, 'from content');
    assert.deepEqual(c2.data.content.fees, [{ type: 'Delegate', usd: 99 }]);
    assert.equal(new Date(c2.data.startDate).toISOString(), eventDate);
    assert.equal(c2.data.label, 'Spring batch');

    // A subdomain already used by another cohort, or equal to the parent's, is silently dropped.
    const c3 = await srv.api('POST', `/api/conferences/${conf._id}/cohorts`, { token: admin, json: { year, subdomain: 'alpha-spring', isCurrent: true } });
    assert.equal(c3.status, 201, JSON.stringify(c3.data));
    assert.equal(c3.data.batchNo, 3);
    assert.equal(c3.data.subdomain, null);
    assert.equal(c3.data.isCurrent, true, 'requested primary');
    assert.equal(c3.data.title, 'Alpha Summit 2027 (updated)', 'defaults to the course title');
    const c4 = await srv.api('POST', `/api/conferences/${conf._id}/cohorts`, { token: admin, json: { year, batchNo: 1, subdomain: 'alpha-summit' } });
    assert.equal(c4.status, 201, JSON.stringify(c4.data));
    assert.equal(c4.data.batchNo, 4, 'a taken batch number moves on to the next free one');
    assert.equal(c4.data.subdomain, null);
    const mc = await srv.api('POST', `/api/conferences/${conf._id}/cohorts`, { token: mentor, json: { year, assignedMentor: STRANGER } });
    assert.equal(mc.status, 201, JSON.stringify(mc.data));
    assert.equal(mc.data.batchNo, 5);
    assert.equal(mc.data.assignedMentor, null, 'a mentor cannot assign somebody else');
    const mc2 = await srv.api('POST', `/api/conferences/${conf._id}/cohorts`, { token: mentor, json: { year: year + 1, assignedMentor: MENTOR } });
    assert.equal(mc2.data.batchNo, 6, 'cohort ids are unique per conference, so a new year keeps counting from the taken ids');
    assert.equal(mc2.data.assignedMentor, MENTOR);

    // c3 became the primary cohort and the conference points at it.
    const afterPrimary = await srv.api('GET', `/api/conferences/${conf._id}`);
    const flags = (await srv.api('GET', `/api/conferences/${conf._id}/cohorts`)).data;
    assert.deepEqual(flags.filter((c) => c.isCurrent).map((c) => c._id), [c3.data._id]);
    assert.equal(afterPrimary.data.currentCohortId, c3.data._id);
    assert.deepEqual(flags.slice(0, 2).map((c) => [c.year, c.batchNo]), [[year + 1, 6], [year, 5]], 'newest year/batch first');

    // Mentors only see cohorts assigned to them.
    const mentorsCohorts = (await srv.api('GET', `/api/conferences/${conf._id}/cohorts`, { token: mentor })).data;
    assert.deepEqual(mentorsCohorts.map((c) => c._id), [mc2.data._id]);

    // Single read.
    const got = await srv.api('GET', `/api/cohorts/${c2.data._id}`);
    assert.equal(got.status, 200);
    assert.equal(got.data.cohortId, `${conf.eventId}-2`);
    assert.equal((await srv.api('GET', `/api/cohorts/${MISSING_ID}`)).status, 404);

    // Update: validation, merge semantics, conflicts.
    assert.equal((await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { json: { title: 'x' } })).status, 401);
    assert.equal((await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { year: 1999 } })).status, 400);
    assert.equal((await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { batchNo: 0 } })).status, 400);
    assert.equal((await srv.api('PUT', `/api/cohorts/${MISSING_ID}`, { token: admin, json: { title: 'x' } })).status, 404);
    assert.equal((await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { batchNo: 1 } })).status, 409, 'year + batch must stay unique');

    const merged = await srv.api('PUT', `/api/cohorts/${c2.data._id}`, {
      token: admin, json: { title: 'Spring batch v2', status: 'completed', content: { description: null, extra: 'new' }, startDate: '', subdomain: 'alpha-spring-2' }
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.data));
    assert.equal(merged.data.title, 'Spring batch v2');
    assert.equal(merged.data.status, 'completed');
    assert.equal(merged.data.startDate, null);
    assert.equal(merged.data.subdomain, 'alpha-spring-2');
    assert.equal(merged.data.content.description, null, 'null clears a key');
    assert.equal(merged.data.content.extra, 'new');
    assert.equal(merged.data.content.theme, 'from content', 'other keys survive a partial update');
    assert.deepEqual(merged.data.content.fees, [{ type: 'Delegate', usd: 99 }]);
    const taken = await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { subdomain: 'beta-forum' } });
    assert.equal(taken.data.subdomain, null, 'a subdomain used by a conference is dropped');
    assert.equal((await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: mentor, json: { assignedMentor: MENTOR } })).status, 403);

    // Make c2 primary through update: c3 loses the flag, the conference follows.
    const primary = await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { isCurrent: true } });
    assert.equal(primary.status, 200);
    assert.equal(primary.data.isCurrent, true);
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}`)).data.currentCohortId, c2.data._id);
    assert.equal((await srv.api('GET', `/api/cohorts/${c3.data._id}`)).data.isCurrent, false);

    // Unset through update: the parent pointer is cleared.
    await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { isCurrent: false } });
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}`)).data.currentCohortId, null);
    assert.equal((await srv.api('GET', `/api/cohorts/${c2.data._id}`)).data.isCurrent, false);

    // set-current toggles on and off.
    assert.equal((await srv.api('PUT', `/api/cohorts/${c3.data._id}/set-current`, { token: admin })).status, 200);
    assert.equal((await srv.api('GET', `/api/cohorts/${c3.data._id}`)).data.isCurrent, true);
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}`)).data.currentCohortId, c3.data._id);
    await srv.api('PUT', `/api/cohorts/${c3.data._id}/set-current`, { token: admin });
    assert.equal((await srv.api('GET', `/api/cohorts/${c3.data._id}`)).data.isCurrent, false);
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}`)).data.currentCohortId, null);
    assert.equal((await srv.api('PUT', `/api/cohorts/${MISSING_ID}/set-current`, { token: admin })).status, 404);

    // Assign mentor: admin only.
    assert.equal((await srv.api('PUT', `/api/cohorts/${c4.data._id}/assign`, { token: mentor, json: { assignedMentor: MENTOR } })).status, 403);
    const assigned = await srv.api('PUT', `/api/cohorts/${c4.data._id}/assign`, { token: admin, json: { assignedMentor: STRANGER } });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.data.assignedMentor, STRANGER);
    assert.deepEqual((await srv.api('GET', `/api/conferences/${conf._id}/cohorts`, { token: stranger })).data.map((c) => c._id), [c4.data._id]);

    // Microsite resolution through the cohort subdomain and through the conference.
    await srv.api('PUT', `/api/cohorts/${c2.data._id}`, { token: admin, json: { subdomain: 'alpha-spring' } });
    const site = await srv.api('GET', '/api/events/by-subdomain/Alpha-Spring');
    assert.equal(site.status, 200, JSON.stringify(site.data));
    assert.equal(site.data._id, conf._id);
    assert.equal(site.data.currentCohort._id, c2.data._id);
    assert.equal(site.data.activeCohort._id, c2.data._id);
    assert.equal(site.data.cohorts.length, 6);
    assert.equal(site.data.eventType, 'conference');
    const root = await srv.api('GET', '/api/events/by-subdomain/alpha-summit');
    assert.equal(root.status, 200);
    assert.equal(root.data.currentCohort, null, 'no primary cohort -> the parent content');

    // Delete: the current pointer is cleared when the primary cohort goes.
    await srv.api('PUT', `/api/cohorts/${c3.data._id}/set-current`, { token: admin });
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}`)).data.currentCohortId, c3.data._id);
    assert.equal((await srv.api('DELETE', `/api/cohorts/${c3.data._id}`)).status, 401);
    assert.deepEqual((await srv.api('DELETE', `/api/cohorts/${c3.data._id}`, { token: admin })).data, { success: true });
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}`)).data.currentCohortId, null);
    assert.equal((await srv.api('DELETE', `/api/cohorts/${c3.data._id}`, { token: admin })).status, 404);
    assert.equal(await CourseCohort.countDocuments({ courseId: conf._id }), 5);
  });

  test('per-conference dashboards, participants, payments, abstracts and enquiries', async () => {
    await Registration.create([
      { name: 'R One', email: 'r1@test.dev', institution: 'U', country: 'IN', category: 'Delegate', eventId: conf._id, eventType: 'conference', paymentStatus: 'paid' },
      { name: 'R Two', email: 'r2@test.dev', institution: 'U', country: 'IN', category: 'Student', eventId: conf._id, eventType: 'conference', cohortId: 'coh-x' }
    ]);
    await Order.create([
      { orderId: 'ord_dash_1', name: 'R One', email: 'r1@test.dev', category: 'Delegate', amount: 12000, currency: 'USD', originalCurrency: 'USD', status: 'paid', eventId: conf._id, eventType: 'conference' },
      { orderId: 'ord_dash_2', name: 'R Two', email: 'r2@test.dev', category: 'Student', amount: 4000, currency: 'EUR', originalCurrency: 'EUR', status: 'pending', eventId: conf._id, eventType: 'conference' },
      { orderId: 'ord_dash_3', name: 'R Two', email: 'r2@test.dev', category: 'Student', amount: 1000, currency: 'GBP', originalCurrency: 'GBP', status: 'failed', eventId: conf._id, eventType: 'conference', cohortId: 'coh-x' }
    ]);
    await Abstract.create({ email: 'a@test.dev', fullName: 'Abs One', eventId: conf._id, eventType: 'conference' });
    await Contact.create({ name: 'Enq', email: 'e@test.dev', message: 'hi', eventId: conf._id, eventType: 'conference' });

    for (const sub of ['dashboard', 'participants', 'payments', 'abstracts', 'enquiries']) {
      assert.equal((await srv.api('GET', `/api/conferences/${conf._id}/${sub}`)).status, 401, `${sub} needs a sign-in`);
    }
    const dash = await srv.api('GET', `/api/conferences/${conf._id}/dashboard`, { token: admin });
    assert.equal(dash.status, 200, JSON.stringify(dash.data));
    assert.equal(dash.data.title, 'Alpha Summit 2027 (updated)');
    assert.equal(dash.data.eventId, conf._id);
    assert.equal(dash.data.stats.totalParticipants, 2);
    assert.equal(dash.data.stats.totalPayments, 3);
    assert.equal(dash.data.stats.paidCount, 1);
    assert.equal(dash.data.stats.pendingCount, 1);
    assert.equal(dash.data.stats.failedCount, 1);
    assert.equal(dash.data.stats.revenue, '120.00');
    assert.equal(dash.data.stats.byCurrency.find((c) => c.currency === 'USD').paidAmount, 120);
    assert.equal(dash.data.stats.byCurrency.find((c) => c.currency === 'EUR').pendingAmount, 40);
    assert.equal(dash.data.stats.byCurrency.find((c) => c.currency === 'GBP').failedAmount, 10);

    const forCohort = await srv.api('GET', `/api/conferences/${conf._id}/dashboard?cohortId=coh-x`, { token: admin });
    assert.equal(forCohort.data.stats.totalParticipants, 1);
    assert.equal(forCohort.data.stats.totalPayments, 1);

    const parts = await srv.api('GET', `/api/conferences/${conf._id}/participants`, { token: admin });
    assert.deepEqual(parts.data.participants.map((p) => p.name).sort(), ['R One', 'R Two']);
    const pays = await srv.api('GET', `/api/conferences/${conf._id}/payments`, { token: admin });
    assert.equal(pays.data.payments.length, 3);
    assert.equal(pays.data.stats.revenue, '120.00');
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}/abstracts`, { token: admin })).data.length, 1);
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}/enquiries`, { token: admin })).data.length, 1);

    // The assigned mentor may look; an unrelated mentor may not; unknown ids are a 404.
    assert.equal((await srv.api('GET', `/api/conferences/${conf._id}/dashboard`, { token: mentor })).status, 200);
    for (const sub of ['dashboard', 'participants', 'payments', 'abstracts', 'enquiries']) {
      assert.equal((await srv.api('GET', `/api/conferences/${conf._id}/${sub}`, { token: stranger })).status, 403, sub);
      assert.equal((await srv.api('GET', `/api/conferences/${MISSING_ID}/${sub}`, { token: admin })).status, 404, sub);
    }
  });

  test('statistics (counts + aggregations) and the sponsor aggregation', async () => {
    const stats = await srv.api('GET', '/api/stats', { token: admin });
    assert.equal(stats.status, 200, JSON.stringify(stats.data));
    assert.equal(stats.data.counts.conferences, 3);
    assert.equal(stats.data.counts.registrations, 2);
    assert.equal(stats.data.counts.abstracts, 1);
    assert.equal(stats.data.counts.mentors, 2);
    assert.equal(stats.data.counts.confUpcoming, 1, 'only conferences with a future date');
    assert.equal(stats.data.counts.confPast, 1);
    assert.equal(stats.data.revenue.paidOrders, 1);
    assert.equal(stats.data.revenue.totalOrders, 3);
    assert.equal(stats.data.revenue.total, 12000);
    assert.equal(stats.data.revenue.currencies.find((c) => c.currency === 'USD').count, 1);
    assert.deepEqual(stats.data.registrations, { paid: 1, unpaid: 1, pending: 0 });
    const now = new Date();
    assert.deepEqual(stats.data.yearly.conferences, [{ _id: now.getUTCFullYear(), count: 3 }]);
    assert.deepEqual(stats.data.monthly.conferences, [{ _id: now.getUTCMonth() + 1, count: 3 }]);
    assert.equal(stats.data.recent.conferences.length, 3);
    assert.equal(stats.data.recent.registrations.length, 2);

    // Mentors: the plain counts are scoped to what they are assigned to.
    const mine = await srv.api('GET', '/api/stats', { token: mentor });
    assert.equal(mine.status, 200, JSON.stringify(mine.data));
    assert.equal(mine.data.counts.conferences, 2);
    const other = await srv.api('GET', '/api/stats', { token: stranger });
    assert.equal(other.data.counts.conferences, 1, 'only the cohort assigned to them counts');

    const sponsors = await srv.api('GET', '/api/sponsors/all');
    assert.equal(sponsors.status, 200);
    assert.equal(sponsors.data.total, 0, 'sponsors were cleared by the update test');
    await srv.api('PUT', `/api/conferences/${conf._id}`, { token: admin, json: { sponsors: [{ name: 'Acme', logo: '/a.png' }, { name: 'Beta Corp' }] } });
    const filled = await srv.api('GET', '/api/sponsors/all');
    assert.equal(filled.data.total, 2);
    assert.equal(filled.data.page, 1);
    assert.equal(filled.data.totalPages, 1);
    assert.equal(filled.data.sponsors[0].sponsorId, conf._id, 'ObjectId converted to a string in the pipeline');
    assert.equal(filled.data.sponsors[0].eventType, 'conference');
    assert.equal(filled.data.sponsors[0].eventTitle, 'Alpha Summit 2027 (updated)');
    assert.deepEqual(filled.data.sponsors.map((s) => s.name).sort(), ['Acme', 'Beta Corp']);
    const paged = await srv.api('GET', '/api/sponsors/all?page=2&limit=1');
    assert.equal(paged.data.sponsors.length, 1);
    assert.equal(paged.data.totalPages, 2);
  });

  test('delete: admin only, and it cascades to cohorts, registrations, orders, abstracts, enquiries and chats', async () => {
    const victim = (await srv.api('POST', '/api/conferences', { token: admin, json: { title: 'Doomed Conf', subdomain: 'doomed' } })).data;
    const keeper = (await srv.api('POST', '/api/conferences', { token: admin, json: { title: 'Keeper Conf', subdomain: 'keeper' } })).data;
    const seed = async (target) => {
      await Registration.create({ name: `Reg ${target.title}`, email: 'x@test.dev', institution: 'U', country: 'IN', category: 'Delegate', eventId: target._id, eventType: 'conference' });
      await Registration.create({ name: `Reg code ${target.title}`, email: 'x@test.dev', institution: 'U', country: 'IN', category: 'Delegate', eventId: target.eventId, eventType: 'conference' });
      await Order.create({ orderId: `ord_${target.eventId}`, name: 'n', email: 'x@test.dev', category: 'Delegate', amount: 100, eventId: target._id });
      await Abstract.create({ email: 'x@test.dev', eventId: target._id });
      await Contact.create({ name: 'n', email: 'x@test.dev', message: 'm', eventId: target._id });
      const session = await ChatSession.create({ visitorId: `v-${target.eventId}`, conferenceId: String(target._id), scope: 'conference' });
      await ChatMessage.create({ sessionId: session._id, text: 'hello' });
      await ChatMessage.create({ conferenceId: String(target._id), text: 'loose message' });
    };
    await seed(victim);
    await seed(keeper);
    await srv.api('POST', `/api/conferences/${victim._id}/cohorts`, { token: admin, json: { year: new Date().getFullYear() } });

    assert.equal((await srv.api('DELETE', `/api/conferences/${victim._id}`)).status, 401);
    assert.equal((await srv.api('DELETE', `/api/conferences/${victim._id}`, { token: mentor })).status, 403, 'only admins delete');
    assert.equal((await srv.api('DELETE', `/api/conferences/${MISSING_ID}`, { token: admin })).status, 404);
    assert.deepEqual((await srv.api('DELETE', `/api/conferences/${victim._id}`, { token: admin })).data, { success: true });

    assert.equal((await srv.api('GET', `/api/conferences/${victim._id}`)).status, 404);
    assert.equal(await Conference.countDocuments({ _id: victim._id }), 0);
    assert.equal(await CourseCohort.countDocuments({ courseId: victim._id }), 0);
    assert.equal(await Registration.countDocuments({ eventId: { $in: [String(victim._id), victim.eventId] } }), 0);
    assert.equal(await Order.countDocuments({ eventId: String(victim._id) }), 0);
    assert.equal(await Abstract.countDocuments({ eventId: String(victim._id) }), 0);
    assert.equal(await Contact.countDocuments({ eventId: String(victim._id) }), 0);
    assert.equal(await ChatSession.countDocuments({ conferenceId: String(victim._id) }), 0);
    assert.equal(await ChatMessage.countDocuments({ conferenceId: String(victim._id) }), 0);
    assert.equal(await ChatMessage.countDocuments({ text: 'hello' }), 1, 'only the surviving conference keeps its chat history');

    // Everything of the other conference is untouched.
    assert.equal(await Conference.countDocuments({ _id: keeper._id }), 1);
    assert.equal(await CourseCohort.countDocuments({ courseId: keeper._id }), 1);
    assert.equal(await Registration.countDocuments({ eventId: { $in: [String(keeper._id), keeper.eventId] } }), 2);
    assert.equal(await Order.countDocuments({ eventId: String(keeper._id) }), 1);
    assert.equal(await ChatSession.countDocuments({ conferenceId: String(keeper._id) }), 1);
    assert.equal(await ChatMessage.countDocuments({ conferenceId: String(keeper._id) }), 1);
  });
});
