/**
 * P07-05 · T-only synthetic UTF-8 notification templates.
 * Excluded from release composition `R` (docs/P07-MAX-LIVE-CONTRACT.md §2.1, LIVE-P1-3).
 */
import type {
  NotificationTemplateInput,
  NotificationTemplatePort,
  RenderedNotificationTemplate,
} from './ports.js';

const textEncoder = new TextEncoder();

function renderSyntheticText(input: NotificationTemplateInput): string {
  switch (input.purpose) {
    case 'REQUEST_ACCEPTED':
      return `Заявка ${input.publicNumber}: статус ${input.clientStatus}${input.isGroupCopy ? ' (копия)' : ''}`;
    case 'STATUS_CHANGED':
      return `Заявка ${input.publicNumber}: новый статус ${input.clientStatus}${input.isGroupCopy ? ' (копия)' : ''}`;
    case 'STAFF_MESSAGE':
      return `Сообщение по заявке ${input.publicNumber}${input.isGroupCopy ? ' (копия)' : ''}: ${input.body}`;
    case 'INQUIRY_REPLY':
      return `Ответ по обращению: ${input.body}`;
    case 'REMOVED_FROM_GROUP':
      return 'Вы исключены из группы истории заявок';
  }
}

/**
 * Deterministic synthetic UTF-8 template renderer (`templateVersion: 1`, `actionTokens: []`).
 * Never includes internal identifiers or unpermitted PII.
 */
export function createSyntheticTemplates(): NotificationTemplatePort {
  return {
    render(input: NotificationTemplateInput): RenderedNotificationTemplate {
      return {
        templateCode: input.purpose,
        templateVersion: 1,
        body: textEncoder.encode(renderSyntheticText(input)),
        actionTokens: [],
      };
    },
  };
}
