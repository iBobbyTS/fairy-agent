const defaultPriority = ['medium', 'high', 'low', 'off', 'xhigh', 'max'];

export function selectableEfforts(efforts = []) {
  return efforts.filter(effort => effort.id !== 'default');
}

export function defaultEffort(efforts) {
  return defaultPriority.find(id => efforts.some(effort => effort.id === id));
}
