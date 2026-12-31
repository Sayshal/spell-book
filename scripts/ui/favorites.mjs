/**
 * Add a spell to actor.system.favorites.
 * @param {string} spellUuid - The spell UUID
 * @param {object} actor - The actor to update
 * @returns {Promise<boolean>} Whether the add succeeded
 */
export async function addSpellToActorFavorites(spellUuid, actor) {
  const actorSpell = findActorSpellByUuid(spellUuid, actor);
  if (!actorSpell) {
    ATLAS.log(2, `Cannot favorite ${spellUuid}; ${actor.name} has no matching spell item`);
    return false;
  }
  const currentFavorites = actor.system.favorites || [];
  const favoriteId = `.Item.${actorSpell.id}`;
  if (currentFavorites.some((fav) => fav.id === favoriteId)) return true;
  await actor.update({ 'system.favorites': [...currentFavorites, { type: 'item', id: favoriteId, sort: 100000 + currentFavorites.length }] });
  ATLAS.log(3, 'Added spell to actor favorites', { spell: actorSpell.name, actor: actor.name });
  return true;
}

/**
 * Remove a spell from actor.system.favorites.
 * @param {string} spellUuid - The spell UUID
 * @param {object} actor - The actor to update
 * @returns {Promise<boolean>} Whether the remove succeeded
 */
export async function removeSpellFromActorFavorites(spellUuid, actor) {
  const actorSpell = findActorSpellByUuid(spellUuid, actor);
  if (!actorSpell) return true;
  const currentFavorites = actor.system.favorites || [];
  const favoriteId = `.Item.${actorSpell.id}`;
  const updatedFavorites = currentFavorites.filter((fav) => fav.id !== favoriteId);
  if (updatedFavorites.length !== currentFavorites.length) {
    await actor.update({ 'system.favorites': updatedFavorites });
    ATLAS.log(3, 'Removed spell from actor favorites', { spell: actorSpell.name, actor: actor.name });
  }
  return true;
}

/**
 * Get the actor's spell items that are in actor.system.favorites.
 * @param {object} actor - The actor to check
 * @returns {object[]} Favorited spell items
 */
export function getActorFavoriteSpells(actor) {
  const favoriteIds = new Set((actor.system.favorites || []).map((fav) => fav.id));
  return actor.itemTypes.spell.filter((spell) => favoriteIds.has(`.Item.${spell.id}`));
}

/**
 * Find an actor's spell item by UUID with enhanced matching.
 * @param {string} spellUuid - The spell UUID to find
 * @param {object} actor - The actor to search
 * @param {object[]} [spells] - Spell items to match against, all of the actor's by default
 * @returns {object|null} The actor's spell item or null
 */
export function findActorSpellByUuid(spellUuid, actor, spells = actor.itemTypes.spell) {
  let spell = actor.items.get(spellUuid);
  if (spell?.type === 'spell') return spell;
  spell = spells.find((s) => {
    if (s._stats?.compendiumSource === spellUuid || s.uuid === spellUuid) return true;
    const parsed = foundry.utils.parseUuid(spellUuid);
    if (parsed.collection) {
      const sourceSpell = fromUuidSync(spellUuid);
      if (sourceSpell?.name === s.name) return true;
    }
    return false;
  });
  return spell || null;
}
