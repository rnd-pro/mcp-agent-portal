const ICONS = {
  arrow_forward: 'arrow',
  autorenew: 'retry',
  cancel: 'shieldAlert',
  category: 'grid',
  delete: 'shieldAlert',
  error: 'alertTriangle',
  forum: 'messageSquare',
  gavel: 'flag',
  history: 'clock',
  lock: 'link',
  lock_open: 'link',
  model_training: 'code',
  monitoring: 'trendUp',
  pause: 'retry',
  play_arrow: 'arrow',
  schedule: 'clock',
  shield: 'shield',
  smart_toy: 'user',
  stop: 'shieldAlert',
  toll: 'wallet',
  verified: 'checkCircle',
  warning: 'alertTriangle',
};

function iconName(icon, fallback = '') {
  return ICONS[icon] || fallback;
}

function attentionFrom(cardFace) {
  let chips = [...(cardFace.meta || []), ...(cardFace.footer || [])];
  let chip = chips.find(item => item.kind === 'error')
    || chips.find(item => item.kind === 'warning');
  if (!chip) return null;
  return {
    active: true,
    message: chip.label,
    tone: chip.kind === 'error' ? 'danger' : 'warning',
    layout: 'strip',
    icon: 'alertTriangle',
  };
}

function dependenciesFrom(cardFace) {
  let chips = (cardFace.footer || []).filter(chip => (
    chip.kind === 'dep-blocked' || chip.kind === 'dep-unlocks'
  ));
  if (!chips.length) return null;
  return {
    text: chips.map(chip => chip.title || chip.label).join(' · '),
  };
}

export function buildKanbanCardPresentation(cardFace = {}) {
  let source = cardFace.raw && typeof cardFace.raw === 'object' ? cardFace.raw : cardFace;
  let footer = cardFace.footer || [];
  let agentChip = source.agent || cardFace.agent || footer.find(chip => chip.kind === 'agent');
  let realization = source.realization || cardFace.realization;
  let positiveSignals = footer.filter(chip => chip.kind === 'status').map(chip => ({
    label: chip.title || chip.label,
    value: chip.label,
    icon: iconName(chip.icon, 'checkCircle'),
    tone: 'teal',
  }));
  let actions = (cardFace.actions || []).map(action => ({
    id: action.id,
    label: action.title,
    title: action.title,
    icon: iconName(action.icon),
    tone: action.kind === 'danger' ? 'danger' : 'primary',
    disabled: Boolean(action.disabled),
  }));
  let model = {
    id: cardFace.id,
    columnId: cardFace.columnId,
    title: cardFace.title,
    description: '',
    attention: attentionFrom(cardFace),
    currentAction: cardFace.ticker?.label || '',
    dependencies: dependenciesFrom(cardFace),
    childRealization: realization ? {
      label: realization.label,
      current: realization.current,
      total: realization.total,
      tone: 'blue',
    } : null,
    agent: agentChip ? {
      name: agentChip.label,
      icon: iconName(agentChip.icon, 'user'),
      accent: agentChip.accent || '',
      local: false,
      provider: source.provider || cardFace.provider || '',
      model: source.model || cardFace.model || '',
    } : null,
    dashboard: positiveSignals.length ? positiveSignals : null,
    actions,
  };
  let modules = ['header'];
  if (model.currentAction) modules.push('currentAction');
  if (model.dependencies) modules.push('dependencies');
  if (model.childRealization) modules.push('childRealization');
  if (model.dashboard) modules.push('dashboard');
  if (model.agent) modules.push('agent');
  return {
    model,
    view: {
      size: 'M',
      layout: 'default',
      modules,
    },
  };
}
