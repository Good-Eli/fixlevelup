import { verifyReviewedMigrationManifest } from './reviewed-expressions.mjs';

const manifest = verifyReviewedMigrationManifest();
// 001-025: the reviewed S3 chain (001-024) plus `20261209000100_staff_pwa_core`
// (migration 045, owner-accepted 07.12.2026). The expected count must name the
// exact reviewed set: a checkout that gains a migration without extending the pin
// in `reviewed-expressions.mjs` has to fail here, never pass silently.
if (manifest.count !== 25) {
  throw new Error(`Expected the reviewed migration set (25), got ${manifest.count}`);
}
process.stdout.write(`Reviewed restore SQL set verified: ${manifest.count} migrations, SHA-256 ${manifest.sha256}\n`);
