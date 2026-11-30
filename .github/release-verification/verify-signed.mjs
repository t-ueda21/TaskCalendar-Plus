import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [file, configPath, expectedSha256] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const publicText = Buffer.from(config.plugins.updater.pubkey, 'base64').toString('utf8');
const publicPacket = Buffer.from(publicText.trimEnd().split(/\r?\n/)[1], 'base64');
assert.equal(publicPacket.length, 42);
assert.equal(publicPacket.toString('ascii', 0, 2), 'Ed');

const signatureText = Buffer.from(fs.readFileSync(file + '.sig', 'utf8').trim(), 'base64').toString('utf8');
const lines = signatureText.trimEnd().split(/\r?\n/);
assert.equal(lines.length, 4);
assert.ok(lines[2].startsWith('trusted comment: '));
const signature = Buffer.from(lines[1], 'base64');
assert.equal(signature.length, 74);
assert.equal(signature.toString('ascii', 0, 2), 'ED');
assert.deepEqual(signature.subarray(2, 10), publicPacket.subarray(2, 10));

// A Minisign ED packet signs a BLAKE2b-512 digest with Ed25519. The second
// signature binds the first signature and the UTF-8 trusted comment.
const key = createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicPacket.subarray(10)]),
  format: 'der', type: 'spki',
});
const contents = fs.readFileSync(file);
const checksum = createHash('sha256').update(contents).digest('hex');
assert.equal(checksum, expectedSha256);
const digest = createHash('blake2b512').update(contents).digest();
assert.ok(verify(null, digest, key, signature.subarray(10)), 'installer signature');
const comment = lines[2].slice('trusted comment: '.length);
assert.ok(verify(null, Buffer.concat([signature.subarray(10), Buffer.from(comment)]), key, Buffer.from(lines[3], 'base64')), 'trusted comment');
console.log(JSON.stringify({ installer: path.basename(file), sha256: checksum, updaterSignature: 'verified' }));
