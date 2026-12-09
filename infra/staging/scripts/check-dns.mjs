/**
 * P07 staging — DNS/TLS preflight for the three staging hostnames.
 *
 * Run this BEFORE starting Caddy: ACME HTTP-01 issuance fails while a name does
 * not resolve to this host, and a CAA record that omits the ACME account URI
 * blocks issuance outright. Failing here is cheap; failing inside Caddy means a
 * silent 502 with an ACME error buried in the journal.
 *
 * Usage:
 *   node infra/staging/scripts/check-dns.mjs --expect-ip 203.0.113.10
 *   node infra/staging/scripts/check-dns.mjs --expect-ip <IP> --tls
 *
 * Exit 0 only when every name resolves to the expected address and no CAA record
 * forbids the ACME CA. `--tls` additionally reports the served certificate.
 */
import { Resolver } from 'node:dns/promises';
import { connect as tlsConnect } from 'node:tls';
import { X509Certificate } from 'node:crypto';

const NAMES = Object.freeze(['fixlevelup.ru', 'www.fixlevelup.ru', 'crm.fixlevelup.ru', 'api.fixlevelup.ru', 'app.fixlevelup.ru']);
/** Let's Encrypt is what Caddy uses by default; CAA must permit it. */
const ACME_CA = 'letsencrypt.org';

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

const expectedIp = argValue('--expect-ip');
const checkTls = process.argv.includes('--tls');

if (expectedIp === undefined || !/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(expectedIp)) {
  process.stderr.write('usage: check-dns.mjs --expect-ip <IPv4> [--tls]\n');
  process.exit(2);
}

const resolver = new Resolver({ timeout: 5000, tries: 2 });

async function resolveA(name) {
  try {
    return await resolver.resolve4(name);
  } catch (error) {
    return { error: error.code ?? 'ERROR' };
  }
}

async function resolveCaa(name) {
  try {
    return await resolver.resolveCaa(name);
  } catch {
    return [];
  }
}

/** Reports the certificate the host actually serves, without trusting it blindly. */
function inspectTls(name) {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host: name, port: 443, servername: name, rejectUnauthorized: false, timeout: 8000 },
      () => {
        const certificate = socket.getPeerCertificate();
        const protocol = socket.getProtocol();
        socket.end();
        if (certificate === null || certificate === undefined || typeof certificate.subject === 'undefined') {
          resolve({ ok: false, reason: 'no certificate presented' });
          return;
        }
        const parsed = new X509Certificate(certificate.raw);
        resolve({
          ok: true,
          protocol,
          subject: parsed.subject.replaceAll('\n', ', '),
          issuer: parsed.issuer.replaceAll('\n', ', '),
          validTo: parsed.validTo,
          subjectAltName: parsed.subjectAltName ?? '',
          selfSigned: parsed.subject === parsed.issuer,
        });
      });
    socket.once('timeout', () => { socket.destroy(); resolve({ ok: false, reason: 'timeout' }); });
    socket.once('error', (error) => { resolve({ ok: false, reason: error.code ?? 'ERROR' }); });
  });
}

const problems = [];
process.stdout.write(`expected A record: ${expectedIp}\n\n`);

for (const name of NAMES) {
  const answer = await resolveA(name);
  if (Array.isArray(answer)) {
    const matches = answer.includes(expectedIp);
    process.stdout.write(`${matches ? 'OK  ' : 'FAIL'} ${name.padEnd(20)} -> ${answer.join(', ')}\n`);
    if (!matches) { problems.push(`${name} does not resolve to ${expectedIp}`); }
    if (answer.length > 1) { problems.push(`${name} has ${String(answer.length)} A records; round-robin hides a stale one`); }
  } else {
    process.stdout.write(`FAIL ${name.padEnd(20)} -> ${answer.error}\n`);
    problems.push(`${name} does not resolve (${answer.error})`);
  }
}

process.stdout.write('\nCAA (must be absent or permit the ACME CA):\n');
for (const name of NAMES) {
  const caa = await resolveCaa(name);
  if (caa.length === 0) {
    process.stdout.write(`OK   ${name.padEnd(20)} -> none\n`);
    continue;
  }
  const issuers = caa.filter((record) => record.issue !== undefined).map((record) => String(record.issue));
  const permitted = issuers.length === 0 || issuers.some((issuer) => issuer.includes(ACME_CA));
  process.stdout.write(`${permitted ? 'OK  ' : 'FAIL'} ${name.padEnd(20)} -> issue: ${issuers.join(', ') || '(none)'}\n`);
  if (!permitted) { problems.push(`${name} CAA forbids ${ACME_CA}: ${issuers.join(', ')}`); }
}

if (checkTls) {
  process.stdout.write('\nserved certificate:\n');
  for (const name of NAMES) {
    const result = await inspectTls(name);
    if (!result.ok) {
      process.stdout.write(`FAIL ${name.padEnd(20)} -> ${result.reason}\n`);
      problems.push(`${name} TLS: ${result.reason}`);
      continue;
    }
    process.stdout.write(`     ${name.padEnd(20)} ${result.protocol ?? '?'}  ${result.selfSigned ? 'SELF-SIGNED' : 'issued'}\n`);
    process.stdout.write(`       issuer:  ${result.issuer}\n`);
    process.stdout.write(`       expires: ${result.validTo}\n`);
    if (result.selfSigned) { problems.push(`${name} serves a self-signed certificate`); }
  }
}

process.stdout.write('\n');
if (problems.length > 0) {
  for (const problem of problems) { process.stderr.write(`problem: ${problem}\n`); }
  process.exit(1);
}
process.stdout.write('DNS preflight passed\n');
