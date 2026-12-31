/** @type {object} Default filter state used when DOM is unavailable. */
export const DEFAULT_FILTER_STATE = Object.freeze({
  name: '',
  minLevel: '',
  maxLevel: '',
  school: '',
  castingTime: '',
  minRange: '',
  maxRange: '',
  damageType: '',
  condition: '',
  requiresSave: '',
  prepared: false,
  favorited: false,
  affordable: false,
  properties: {},
  materialCostly: false,
  target: '',
  source: ''
});

/**
 * Read the current filter state from the DOM.
 * @param {HTMLElement} formElement - The filter form/container element
 * @returns {object} The current filter state
 */
export function getFilterState(formElement) {
  if (!formElement) return { ...DEFAULT_FILTER_STATE };
  const properties = {};
  for (const btn of formElement.querySelectorAll('.prop-toggle[data-filter-prop]')) {
    const state = btn.dataset.state;
    if (state === 'include' || state === 'exclude') properties[btn.dataset.filterProp] = state;
  }
  return {
    name: formElement.querySelector('[name="filter-name"]')?.value || '',
    minLevel: formElement.querySelector('[name="filter-min-level"]')?.value || '',
    maxLevel: formElement.querySelector('[name="filter-max-level"]')?.value || '',
    school: formElement.querySelector('[name="filter-school"]')?.value || '',
    castingTime: formElement.querySelector('[name="filter-castingTime"]')?.value || '',
    minRange: formElement.querySelector('[name="filter-min-range"]')?.value || '',
    maxRange: formElement.querySelector('[name="filter-max-range"]')?.value || '',
    damageType: formElement.querySelector('[name="filter-damageType"]')?.value || '',
    condition: formElement.querySelector('[name="filter-condition"]')?.value || '',
    requiresSave: formElement.querySelector('[name="filter-requiresSave"]')?.value || '',
    prepared: formElement.querySelector('[name="filter-prepared"]')?.checked || false,
    favorited: formElement.querySelector('[name="filter-favorited"]')?.checked || false,
    affordable: formElement.querySelector('[name="filter-affordable"]')?.checked || false,
    properties,
    materialCostly: formElement.querySelector('[name="filter-material-costly"]')?.checked || false,
    target: formElement.querySelector('[name="filter-target"]')?.value || '',
    source: formElement.querySelector('[name="filter-source"]')?.value || ''
  };
}
