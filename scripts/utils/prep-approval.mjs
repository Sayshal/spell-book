import { FLAGS, MESSAGE_TYPES, MODULE, TEMPLATES } from '../constants.mjs';
import { parseClassSpellKey } from '../data/class-spell-key.mjs';
import { SpellManager } from '../managers/_module.mjs';
const { renderTemplate } = foundry.applications.handlebars;

/** Approval states stored on the chat card. */
const STATUS = { PENDING: 'pending', APPROVED: 'approved', DENIED: 'denied' };

/**
 * Link text for a class spell key.
 * @param {string} key - Class spell key
 * @returns {string} A content link, or the raw uuid when the spell is unknown
 */
function spellLink(key) {
  const uuid = parseClassSpellKey(key).spellUuid;
  const name = fromUuidSync(uuid)?.name;
  return name ? `@UUID[${uuid}]{${name}}` : uuid;
}

/**
 * Sort class spell keys by spell level, then name.
 * @param {string[]} keys - Class spell keys
 * @returns {string[]} The sorted keys
 */
function byLevel(keys) {
  const info = (key) => {
    const uuid = parseClassSpellKey(key).spellUuid;
    return { level: SpellManager.spellInfo(uuid).level ?? 0, name: fromUuidSync(uuid)?.name ?? '' };
  };
  return keys
    .map((key) => ({ key, ...info(key) }))
    .sort((a, b) => a.level - b.level || a.name.localeCompare(b.name, game.i18n.lang))
    .map((entry) => entry.key);
}

/**
 * Whisper the GMs a card holding a blocked prepared set for approval.
 * @param {object} actor - The actor document
 * @param {string} classId - The class identifier
 * @param {string[]} uuids - Proposed prepared spell UUIDs
 * @param {object} receipt - The referee receipt for the proposal
 * @returns {Promise<object>} The created chat message
 */
export async function requestPrepApproval(actor, classId, uuids, receipt) {
  const className = actor.spellcastingClasses?.[classId]?.name ?? classId;
  const content = await renderTemplate(TEMPLATES.DIALOGS.PREP_APPROVAL, {
    className,
    rows: byLevel([...receipt.adds, ...receipt.drops]).map((key) => ({ added: receipt.adds.includes(key), link: spellLink(key) })),
    issues: receipt.violations.filter((v) => !v.warning).map((v) => ({ spell: v.key ? spellLink(v.key) : '', reason: SpellManager.describeViolation(v) }))
  });
  const message = await ChatMessage.create({
    content: await foundry.applications.ux.TextEditor.implementation.enrichHTML(content),
    speaker: ChatMessage.getSpeaker({ actor }),
    whisper: ChatMessage.getWhisperRecipients('GM').map((u) => u.id),
    flags: { [MODULE.ID]: { [FLAGS.MESSAGE_TYPE]: MESSAGE_TYPES.PREP_APPROVAL, actorUuid: actor.uuid, classId, uuids, userId: game.user.id, status: STATUS.PENDING } }
  });
  ui.notifications.info('SPELLBOOK.Referee.Approval.Sent', { localize: true });
  return message;
}

/**
 * Apply or refuse a pending request from its chat card (GM only).
 * @param {object} message - The approval chat message
 * @param {boolean} approve - Whether to apply the proposal
 * @returns {Promise<void>}
 */
async function resolvePrepApproval(message, approve) {
  const data = message.flags[MODULE.ID];
  if (data.status !== STATUS.PENDING) return;
  const actor = await fromUuid(data.actorUuid);
  if (approve && actor) await SpellManager.savePreparedUuids(actor, data.classId, data.uuids, { override: true });
  await message.update({ [`flags.${MODULE.ID}.status`]: approve && actor ? STATUS.APPROVED : STATUS.DENIED, [`flags.${MODULE.ID}.resolvedBy`]: game.user.name });
}

/**
 * Show the request status and wire the GM's Approve and Deny buttons.
 * @param {object} message - The rendered chat message
 * @param {HTMLElement} html - The message element
 */
export function onRenderPrepApproval(message, html) {
  const data = message.flags?.[MODULE.ID];
  if (data?.[FLAGS.MESSAGE_TYPE] !== MESSAGE_TYPES.PREP_APPROVAL) return;
  const buttons = html.querySelector('.prep-approval-buttons');
  const status = html.querySelector('.prep-approval-status');
  if (data.status !== STATUS.PENDING) {
    buttons?.remove();
    if (status) status.textContent = _loc(`SPELLBOOK.Referee.Approval.${data.status === STATUS.APPROVED ? 'Approved' : 'Denied'}`, { name: data.resolvedBy ?? '' });
    return;
  }
  if (status) status.textContent = _loc('SPELLBOOK.Referee.Approval.Pending');
  if (!game.user.isGM) {
    buttons?.remove();
    return;
  }
  buttons?.querySelector('[data-action="approvePrep"]')?.addEventListener('click', () => resolvePrepApproval(message, true));
  buttons?.querySelector('[data-action="denyPrep"]')?.addEventListener('click', () => resolvePrepApproval(message, false));
}
