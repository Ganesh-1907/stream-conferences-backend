// Regression tests for the chat controllers: visitor sessions, visitor messages, the staff views
// (list, history, reply, read marker, open/closed) and the legacy chat-messages endpoints.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Conference } from '../models/Conference.js';
import { ChatSession } from '../models/ChatSession.js';
import { ChatMessage } from '../models/ChatMessage.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const MISSING_ID = '64b64b64b64b64b64b64b64b';

describe('chat sessions and messages', () => {
  let srv;
  let admin;
  let conf;
  let mainSession;
  let confSession;
  let brandNew;

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    admin = await srv.login('admin', ADMIN_PASSWORD);
    conf = await Conference.create({
      title: 'Chat Conf', slug: 'chat-conf', subdomain: 'chat-conf', eventId: 'SCC80001', announcedBy: 'admin',
      eventDate: new Date(Date.now() + 30 * 86400000), visibility: 'public'
    });
  });
  after(async () => { await srv.stop(); });

  test('a visitor session is created once and then reused and refreshed', async () => {
    assert.equal((await srv.api('POST', '/api/chat/session', { json: {} })).status, 400);

    const created = await srv.api('POST', '/api/chat/session', { json: { visitorId: 'vis-main' } });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    mainSession = created.data;
    assert.equal(mainSession.visitorName, 'Visitor');
    assert.equal(mainSession.scope, 'main');
    assert.equal(mainSession.status, 'open');
    assert.equal(mainSession.conferenceId, null);
    assert.equal(mainSession.unreadByAdmin, 0);
    assert.ok(mainSession.lastMessageAt);

    const again = await srv.api('POST', '/api/chat/session', { json: { visitorId: 'vis-main', visitorName: 'Vee', visitorEmail: 'vee@test.dev', visitorPhone: '123', visitorCountry: 'IN' } });
    assert.equal(again.data._id, mainSession._id, 'the same visitor keeps the same session');
    assert.equal(again.data.visitorName, 'Vee');
    assert.equal(again.data.visitorEmail, 'vee@test.dev');
    assert.equal(again.data.visitorCountry, 'IN');

    const forConf = await srv.api('POST', '/api/chat/session', {
      json: { visitorId: 'vis-conf', conferenceId: String(conf._id), eventId: 'SCC80001', conferenceTitle: 'Chat Conf', visitorName: 'Cee' }
    });
    confSession = forConf.data;
    assert.equal(confSession.scope, 'conference');
    assert.equal(confSession.conferenceId, String(conf._id));
    assert.equal(confSession.eventId, 'SCC80001');
    assert.equal(confSession.conferenceTitle, 'Chat Conf');

    // The same person arriving with a new browser id is matched through their e-mail.
    const second = await srv.api('POST', '/api/chat/session', {
      json: { visitorId: 'vis-new-browser', visitorEmail: 'vee@test.dev', conferenceId: String(conf._id), eventId: 'SCC80001' }
    });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(await ChatSession.countDocuments({ visitorEmail: 'vee@test.dev' }), 1, 'no duplicate session is created');
    const adopted = await ChatSession.findById(mainSession._id).lean();
    assert.equal(adopted.visitorId, 'vis-new-browser', 'the existing session adopts the new browser id');
    assert.equal(adopted.conferenceId, String(conf._id));
    assert.equal(adopted.scope, 'conference');
  });

  test('visitor messages: validation, session creation, unread counter and history', async () => {
    assert.equal((await srv.api('POST', '/api/chat/visitor/message', { json: { visitorId: 'v' } })).status, 400);
    assert.equal((await srv.api('POST', '/api/chat/visitor/message', { json: { text: '   ', visitorId: 'v' } })).status, 400);

    const first = await srv.api('POST', '/api/chat/visitor/message', { json: { visitorId: 'vis-brand-new', text: '  Hello there  ', visitorName: 'Newbie' } });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.message.text, 'Hello there');
    assert.equal(first.data.message.sender, 'visitor');
    assert.equal(first.data.message.senderName, 'Newbie');
    assert.equal(first.data.session.visitorName, 'Newbie');
    assert.equal(first.data.session.unreadByAdmin, 1);
    assert.equal(first.data.message.sessionId, first.data.session._id);
    brandNew = first.data.session;

    const second = await srv.api('POST', '/api/chat/visitor/message', { json: { visitorId: 'vis-brand-new', text: 'Anyone?', visitorEmail: 'newbie@test.dev' } });
    assert.equal(second.data.session._id, first.data.session._id);
    assert.equal(second.data.session.unreadByAdmin, 2);
    assert.equal(second.data.session.visitorEmail, 'newbie@test.dev');

    const history = await srv.api('GET', '/api/chat/visitor/vis-brand-new/history');
    assert.equal(history.status, 200);
    assert.equal(history.data.session._id, first.data.session._id);
    assert.deepEqual(history.data.messages.map((m) => m.text), ['Hello there', 'Anyone?']);
    assert.deepEqual((await srv.api('GET', '/api/chat/visitor/never-seen/history')).data, { session: null, messages: [] });

    const viaConf = await srv.api('POST', '/api/chat/visitor/message', {
      json: { visitorId: 'vis-conf', text: 'About the conference', conferenceId: String(conf._id), conferenceTitle: 'Chat Conf' }
    });
    assert.equal(viaConf.data.session._id, confSession._id);
    assert.equal(viaConf.data.session.unreadByAdmin, 1);
    const confHistory = await srv.api('GET', `/api/chat/visitor/vis-conf/history?conferenceId=${conf._id}`);
    assert.equal(confHistory.data.messages.length, 1);
  });

  test('staff views: list with filters, history, reply, read marker and open/closed', async () => {
    assert.equal((await srv.api('GET', '/api/chat/sessions')).status, 401);
    const all = await srv.api('GET', '/api/chat/sessions', { token: admin });
    assert.equal(all.status, 200);
    assert.ok(all.data.length >= 3);
    const times = all.data.map((s) => new Date(s.lastMessageAt).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a), 'most recent conversation first');

    const main = await srv.api('GET', '/api/chat/sessions?scope=main', { token: admin });
    assert.ok(main.data.every((s) => s.scope === 'main' || !s.conferenceId));
    const confOnly = await srv.api('GET', '/api/chat/sessions?scope=conference', { token: admin });
    assert.ok(confOnly.data.length >= 1);
    assert.ok(confOnly.data.every((s) => s.conferenceId));
    const byConf = await srv.api('GET', `/api/chat/sessions?conferenceId=${conf._id}`, { token: admin });
    assert.ok(byConf.data.some((s) => s._id === confSession._id));
    const byMain = await srv.api('GET', '/api/chat/sessions?conferenceId=main', { token: admin });
    assert.ok(byMain.data.some((s) => s._id === brandNew._id));
    assert.ok(!byMain.data.some((s) => s._id === confSession._id));
    const byCode = await srv.api('GET', '/api/chat/sessions?conferenceId=SCC80001', { token: admin });
    assert.ok(byCode.data.some((s) => s._id === confSession._id), 'sessions are also found by the event code');

    // Reading the history of a session.
    assert.equal((await srv.api('GET', `/api/chat/sessions/${confSession._id}/messages`)).status, 401);
    assert.equal((await srv.api('GET', `/api/chat/sessions/${MISSING_ID}/messages`, { token: admin })).status, 404);
    const msgs = await srv.api('GET', `/api/chat/sessions/${confSession._id}/messages`, { token: admin });
    assert.deepEqual(msgs.data.map((m) => m.text), ['About the conference']);

    // Replying.
    assert.equal((await srv.api('POST', `/api/chat/sessions/${confSession._id}/messages`, { json: { text: 'hi' } })).status, 401);
    assert.equal((await srv.api('POST', `/api/chat/sessions/${confSession._id}/messages`, { token: admin, json: { text: '  ' } })).status, 400);
    assert.equal((await srv.api('POST', `/api/chat/sessions/${MISSING_ID}/messages`, { token: admin, json: { text: 'hi' } })).status, 404);
    const before = new Date((await ChatSession.findById(confSession._id).lean()).lastMessageAt).getTime();
    await new Promise((r) => setTimeout(r, 15));
    const reply = await srv.api('POST', `/api/chat/sessions/${confSession._id}/messages`, { token: admin, json: { text: ' We are here ' } });
    assert.equal(reply.status, 201, JSON.stringify(reply.data));
    assert.equal(reply.data.text, 'We are here');
    assert.equal(reply.data.sender, 'admin');
    assert.equal(reply.data.senderName, 'admin');
    assert.equal(reply.data.sessionId, confSession._id);
    assert.ok(new Date((await ChatSession.findById(confSession._id).lean()).lastMessageAt).getTime() > before);
    const named = await srv.api('POST', `/api/chat/sessions/${confSession._id}/messages`, { token: admin, json: { text: 'again', senderName: 'Support Team' } });
    assert.equal(named.data.senderName, 'Support Team');
    assert.deepEqual((await srv.api('GET', `/api/chat/sessions/${confSession._id}/messages`, { token: admin })).data.map((m) => m.text), ['About the conference', 'We are here', 'again']);

    // The read marker returns the updated session.
    assert.equal((await ChatSession.findById(confSession._id).lean()).unreadByAdmin, 1);
    assert.equal((await srv.api('POST', `/api/chat/sessions/${confSession._id}/read`)).status, 401);
    const read = await srv.api('POST', `/api/chat/sessions/${confSession._id}/read`, { token: admin });
    assert.equal(read.status, 200);
    assert.equal(read.data._id, confSession._id);
    assert.equal(read.data.unreadByAdmin, 0, 'the response is the document after the update');
    assert.equal((await srv.api('POST', `/api/chat/sessions/${MISSING_ID}/read`, { token: admin })).status, 404);

    // Closing and re-opening.
    assert.equal((await srv.api('POST', `/api/chat/sessions/${confSession._id}/status`, { token: admin, json: { status: 'archived' } })).status, 400);
    assert.equal((await srv.api('POST', `/api/chat/sessions/${confSession._id}/status`, { token: admin, json: {} })).status, 400);
    const closed = await srv.api('POST', `/api/chat/sessions/${confSession._id}/status`, { token: admin, json: { status: 'closed' } });
    assert.equal(closed.status, 200);
    assert.equal(closed.data.status, 'closed', 'the response is the document after the update');
    assert.equal((await ChatSession.findById(confSession._id).lean()).status, 'closed');
    assert.equal((await srv.api('POST', `/api/chat/sessions/${confSession._id}/status`, { token: admin, json: { status: 'open' } })).data.status, 'open');
    assert.equal((await srv.api('POST', `/api/chat/sessions/${MISSING_ID}/status`, { token: admin, json: { status: 'open' } })).status, 404);
  });

  test('the legacy chat-messages endpoints store and find messages by conference id, event code or slug', async () => {
    assert.equal((await srv.api('POST', '/api/chat-messages', { json: { message: 'no conference' } })).status, 400);
    assert.equal((await srv.api('POST', '/api/chat-messages', { json: { conferenceId: 'x', message: '   ' } })).status, 400);

    const a = await srv.api('POST', '/api/chat-messages', { json: { conferenceId: String(conf._id), senderName: 'Ann', message: 'by id' } });
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal(a.data.senderName, 'Ann');
    assert.equal(a.data.text, 'by id');
    assert.equal(a.data.message, 'by id');
    assert.equal(a.data.sender, 'visitor');
    assert.equal(a.data.senderRole, 'attendee');
    const b = await srv.api('POST', '/api/chat-messages', { json: { conferenceId: 'SCC80001', text: 'by code', sender: 'admin' } });
    assert.equal(b.status, 201);
    assert.equal(b.data.senderName, 'Guest Visitor');
    assert.equal(b.data.sender, 'admin');
    assert.equal(b.data.senderRole, 'admin');
    await srv.api('POST', '/api/chat-messages', { json: { conferenceId: 'chat-conf', message: 'by slug' } });
    await srv.api('POST', '/api/chat-messages', { json: { conferenceId: 'unrelated-event', message: 'elsewhere' } });

    for (const ref of [String(conf._id), 'SCC80001', 'chat-conf']) {
      const list = await srv.api('GET', `/api/chat-messages?conferenceId=${encodeURIComponent(ref)}`);
      assert.equal(list.status, 200);
      assert.deepEqual(list.data.map((m) => m.text), ['by id', 'by code', 'by slug'], `lookup by ${ref}`);
    }
    const unknown = await srv.api('GET', '/api/chat-messages?conferenceId=unrelated-event');
    assert.deepEqual(unknown.data.map((m) => m.text), ['elsewhere']);
    assert.equal((await srv.api('GET', '/api/chat-messages')).data.length, await ChatMessage.countDocuments({ sessionId: { $exists: false } }) + await ChatMessage.countDocuments({ sessionId: { $exists: true } }));
  });
});
