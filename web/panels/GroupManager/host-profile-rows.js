// Rows and edits of the operation profiles card (HostProfiles.js). A saved profile may set only some fields;
// Agent Pool fills the rest from its base profile. A field the profile does not set is shown empty with the
// inherited value as its placeholder and named in the row's source, so an inherited value is never mistaken
// for an explicit one (an explicit 0 shows as 0). An edit stores only the field edited; clearing a number
// field returns it to the inherited value instead of writing 0.

export const PROFILE_NUMBER_FIELDS = Object.freeze([
  'cpu',
  'ramMb',
  'gpu',
  'diskMb',
]);

/**
 * @typedef {(key: string, params?: Record<string, unknown>) => string} Translate
 */

function isSet(saved, field) {
  return Boolean(saved) && saved[field] !== undefined && saved[field] !== null;
}

/**
 * One row of the card.
 *
 * @param {string} name
 * @param {Record<string, any>|undefined} saved the saved fields of the profile, if any
 * @param {Record<string, any>} inherited the values a field gets when the profile does not set it
 * @param {Translate} t
 */
export function profileRow(name, saved, inherited, t) {
  let valueOf = field => (isSet(saved, field) ? saved[field] : inherited?.[field]);
  let isolation = valueOf('isolation') ?? 'standard';
  let inheritedFields = PROFILE_NUMBER_FIELDS.filter(field => !isSet(saved, field));
  let source = [t(saved ? 'host.profiles.saved' : 'host.profiles.builtIn')];
  if (saved && inheritedFields.length) {
    source.push(t('host.profiles.inherits', {
      fields: inheritedFields.map(field => `${t(`host.profiles.${field}`)}: ${inherited?.[field] ?? '-'}`).join('; '),
    }));
  }
  if (valueOf('test') === true && isolation === 'standard') source.push(t('host.profiles.testMinimum'));
  let numbers = {};
  for (let field of PROFILE_NUMBER_FIELDS) {
    numbers[field] = isSet(saved, field) || !saved ? String(valueOf(field) ?? '') : '';
    numbers[`${field}Inherited`] = String(inherited?.[field] ?? '');
  }
  return {
    name,
    ...numbers,
    exclusive: (valueOf('exclusive') ?? []).join(', '),
    light: valueOf('light') === true,
    isolation,
    test: valueOf('test') === true,
    source: source.join('; '),
    notSaved: !saved,
  };
}

/**
 * The saved fields of a profile after one edit.
 *
 * @param {Record<string, any>|undefined} saved
 * @param {string} field
 * @param {string|boolean} value the input's value (text) or checked state
 * @param {(text: string) => string[]} exclusiveList
 * @returns {Record<string, any>}
 */
export function profileWithField(saved, field, value, exclusiveList) {
  let next = {
    ...(saved ?? {}),
  };
  if (PROFILE_NUMBER_FIELDS.includes(field)) {
    let text = String(value).trim();
    if (text === '') delete next[field];
    else next[field] = Number(text);
  } else if (field === 'exclusive') {
    next.exclusive = exclusiveList(String(value));
  } else {
    next[field] = value;
  }
  return next;
}
