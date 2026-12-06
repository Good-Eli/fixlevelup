/**
 * P07-ADAPTER-CORE · общий пакет `apps/api/src/channels/shared/`
 * (docs/P07-ADAPTER-CONTRACT.md §2.7; D104, D108, D110–D114).
 *
 * Единственная точка входа для `P07-VK`, `P07-MAX` и `P07-TG`: адаптеры
 * импортируют отсюда порты, inline-AEAD, endpoint-команды, раннер пульта,
 * типографику, мастер `А2` и read-only ориентир цены — без дублирования.
 */
export * from './ports.js';
export * from './inline-cipher.js';
export * from './endpoints.js';
export * from './living-card-runner.js';
export * from './typography.js';
export * from './intake-wizard.js';
export * from './estimate-preview.js';
export * from './files-sheet.js';
