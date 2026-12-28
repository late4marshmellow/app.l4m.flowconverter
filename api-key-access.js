'use strict';

const requiredScopes = new Map([
  ['homey.device', 'Devices'],
  ['homey.flow', 'Flows'],
]);

const extraLabels = new Map([
  ['homey.alarm', 'Alarms'],
  ['homey.app', 'Apps'],
  ['homey.dashboard', 'Dashboards'],
  ['homey.geolocation', 'Location'],
  ['homey.insights', 'Insights'],
  ['homey.logic', 'Variables'],
  ['homey.mood', 'Moods'],
  ['homey.notifications', 'Notifications'],
  ['homey.presence', 'Presence'],
  ['homey.system', 'System'],
  ['homey.updates', 'Updates'],
  ['homey.user', 'Users'],
  ['homey.zone', 'Zones'],
]);

function summarizeApiKeyAccess(session) {
  const scopes = session?.intersectedScopes;
  if (!Array.isArray(scopes) || !scopes.every(scope => typeof scope === 'string')) {
    return { status: 'unavailable' };
  }
  if (scopes.includes('homey')) {
    return { status: 'checked', missing: [], extra: ['Full Access to Homey'] };
  }

  const missing = [...requiredScopes].filter(([scope]) => !scopes.includes(scope)).map(([, label]) => label);
  const extras = scopes.map(scope => scope.split('.', 2).join('.'))
    .filter(group => group.startsWith('homey.') && !requiredScopes.has(group))
    .map(group => extraLabels.get(group) || 'Other Homey permissions');
  return { status: 'checked', missing, extra: [...new Set(extras)].sort() };
}

module.exports = summarizeApiKeyAccess;
