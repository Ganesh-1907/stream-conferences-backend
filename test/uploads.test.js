import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const uploadsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'uploads');

// 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>');

const form = (buffer, filename, type, field = 'file') => {
  const body = new FormData();
  body.append(field, new Blob([buffer], { type }), filename);
  return body;
};

describe('uploads and file serving', () => {
  let srv;
  let adminToken;
  const created = [];

  const keyOf = (url) => url.split('/').pop();
  const upload = (buffer, filename, type, token = adminToken) =>
    srv.api('POST', '/api/uploads', { token, form: form(buffer, filename, type) });

  before(async () => {
    srv = await startServer();
    adminToken = await srv.login('admin', ADMIN_PASSWORD);
  });
  after(async () => {
    for (const file of created) fs.rmSync(path.join(uploadsDir, file), { force: true });
    await srv.stop();
  });

  test('anonymous visitors cannot upload', async () => {
    // `null` (not undefined) so the helper's default admin token is not substituted.
    const res = await upload(PNG, 'a.png', 'image/png', null);
    assert.equal(res.status, 401);
  });

  test('HTML, scripts and disguised files are refused', async () => {
    const html = Buffer.from('<html><script>alert(document.domain)</script></html>');
    const refused = [
      [html, 'page.html', 'text/html'],
      [html, 'page.htm', 'text/html'],
      [html, 'trick.png.html', 'image/png'],
      [Buffer.from('alert(1)'), 'x.js', 'application/javascript'],
      [Buffer.from('<?php echo 1;'), 'x.php', 'application/x-php'],
      [html, 'evil.png', 'image/png'], // HTML pretending to be a PNG
      [html, 'evil.pdf', 'application/pdf'],
      [html, 'noextension', 'text/html']
    ];
    for (const [buffer, name, type] of refused) {
      const res = await upload(buffer, name, type);
      assert.equal(res.status, 400, `${name} should be refused, got ${res.status}`);
    }
  });

  test('images and documents upload and are served with the right type and nosniff', async () => {
    const png = await upload(PNG, 'logo.png', 'image/png');
    assert.equal(png.status, 201, JSON.stringify(png.data));
    created.push(keyOf(png.data.url));
    assert.match(png.data.url, /^\/uploads\/.+\.png$/);
    const served = await fetch(`${srv.baseUrl}${png.data.url}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');

    const pdf = await upload(PDF, 'brochure.pdf', 'application/pdf');
    assert.equal(pdf.status, 201, JSON.stringify(pdf.data));
    created.push(keyOf(pdf.data.url));
    const pdfServed = await fetch(`${srv.baseUrl}${pdf.data.url}`);
    assert.equal(pdfServed.headers.get('content-type'), 'application/pdf');
    assert.ok(!(pdfServed.headers.get('content-security-policy') || '').includes('sandbox'), 'PDF viewer must not be sandboxed');

    // Named downloads keep working.
    const named = await fetch(`${srv.baseUrl}${pdf.data.url}?name=my-brochure`);
    assert.match(named.headers.get('content-disposition'), /attachment; filename="my-brochure\.pdf"/);
  });

  test('the uploader\'s claimed content-type is ignored', async () => {
    const res = await upload(PDF, 'claims-html.pdf', 'text/html');
    assert.equal(res.status, 201, JSON.stringify(res.data));
    created.push(keyOf(res.data.url));
    const served = await fetch(`${srv.baseUrl}${res.data.url}`);
    assert.equal(served.headers.get('content-type'), 'application/pdf');
    const viaApi = await fetch(`${srv.baseUrl}/api/files/${keyOf(res.data.url)}`);
    assert.equal(viaApi.status, 200);
    assert.equal(viaApi.headers.get('content-type'), 'application/pdf');
    assert.equal(viaApi.headers.get('x-content-type-options'), 'nosniff');
  });

  test('SVG still renders as an image but can never run scripts when opened directly', async () => {
    const res = await upload(SVG, 'mark.svg', 'image/svg+xml');
    assert.equal(res.status, 201, JSON.stringify(res.data));
    created.push(keyOf(res.data.url));
    const served = await fetch(`${srv.baseUrl}${res.data.url}`);
    assert.equal(served.headers.get('content-type'), 'image/svg+xml');
    assert.match(served.headers.get('content-security-policy') || '', /sandbox/);
  });

  test('files already on disk with a dangerous extension are served as a download, never rendered', async () => {
    const name = `__test_${crypto.randomBytes(4).toString('hex')}.html`;
    fs.writeFileSync(path.join(uploadsDir, name), '<script>alert(1)</script>');
    created.push(name);
    const direct = await fetch(`${srv.baseUrl}/uploads/${name}`);
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('content-type'), 'application/octet-stream');
    assert.match(direct.headers.get('content-disposition') || '', /attachment/);
    assert.equal(direct.headers.get('x-content-type-options'), 'nosniff');
    const viaApi = await fetch(`${srv.baseUrl}/api/files/${name}`);
    assert.equal(viaApi.headers.get('content-type'), 'application/octet-stream');
    assert.match(viaApi.headers.get('content-disposition') || '', /attachment/);
  });

  test('path traversal in /api/files is refused', async () => {
    const res = await fetch(`${srv.baseUrl}/api/files/..%2F..%2Fpackage.json`);
    assert.ok([400, 404].includes(res.status));
  });

  test('the public abstract form refuses non-document uploads and accepts a PDF', async () => {
    const bad = new FormData();
    bad.append('fullName', 'A. Author');
    bad.append('email', 'author@test.dev');
    bad.append('abstractFile', new Blob([Buffer.from('<html></html>')], { type: 'text/html' }), 'abstract.html');
    const refused = await srv.api('POST', '/api/abstracts/submit', { form: bad });
    assert.equal(refused.status, 400, JSON.stringify(refused.data));

    const good = new FormData();
    good.append('fullName', 'A. Author');
    good.append('email', 'author@test.dev');
    good.append('institution', 'Test University');
    good.append('country', 'India');
    good.append('track', 'General');
    good.append('summary', 'A short summary.');
    good.append('abstractFile', new Blob([PDF], { type: 'application/pdf' }), 'abstract.pdf');
    const accepted = await srv.api('POST', '/api/abstracts/submit', { form: good });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.data));
    created.push(keyOf(accepted.data.abstractFile));
    assert.match(accepted.data.abstractFile, /\.pdf$/);

    const listed = await srv.api('GET', '/api/abstracts', { token: adminToken });
    assert.equal(listed.status, 200);
    assert.ok(listed.data.some((a) => a.email === 'author@test.dev'));
  });

  test('the public abstract form accepts Word documents (.docx and .doc) as well as PDF', async () => {
    const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml synthetic docx body')]);
    const DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.from('synthetic doc body')]);
    const cases = [
      ['abstract.docx', DOCX, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', /\.docx$/],
      ['abstract.doc', DOC, 'application/msword', /\.doc$/],
    ];
    for (const [filename, buffer, type, extPattern] of cases) {
      const body = new FormData();
      body.append('fullName', 'W. Author');
      body.append('email', `word-${filename.split('.').pop()}@test.dev`);
      body.append('institution', 'Test University');
      body.append('country', 'India');
      body.append('abstractFile', new Blob([buffer], { type }), filename);
      const res = await srv.api('POST', '/api/abstracts/submit', { form: body });
      assert.equal(res.status, 201, `${filename}: ${JSON.stringify(res.data)}`);
      created.push(keyOf(res.data.abstractFile));
      assert.match(res.data.abstractFile, extPattern);
    }

    // A type that is not a PDF or Word document still gets a clear message naming the allowed formats.
    const bad = new FormData();
    bad.append('fullName', 'X. Author');
    bad.append('email', 'x-author@test.dev');
    bad.append('abstractFile', new Blob([PNG], { type: 'image/png' }), 'abstract.png');
    const refused = await srv.api('POST', '/api/abstracts/submit', { form: bad });
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /PDF, DOC or DOCX/);
  });

  test('a multi-recipient e-mail field is refused (the mail server cannot be used as a spam relay)', async () => {
    const body = new FormData();
    body.append('fullName', 'Spammer');
    body.append('email', 'a@example.com,b@example.com');
    body.append('abstractFile', new Blob([PDF], { type: 'application/pdf' }), 'abstract.pdf');
    const res = await srv.api('POST', '/api/abstracts/submit', { form: body });
    assert.equal(res.status, 400);
  });
});
