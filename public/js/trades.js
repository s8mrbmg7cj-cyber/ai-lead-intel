// The usual jobs and emergencies for each trade. One copy, used by the sign-up pages
// in the browser and by lib/quick-setup.js on the server.
// For emergencies, the ones after "|" start turned off.
export const TRADE_LIST = {
  plumbing: { name: 'Plumbing', jobs: 'Leaks,Clogged drains,Water heaters,Toilets,Faucets and sinks,Sewer lines,Burst pipes,Garbage disposals', emg: 'Burst pipe or flooding,Sewage backing up,No water in the house|No hot water,Only toilet is clogged' },
  hvac: { name: 'HVAC', jobs: 'AC repair,Heating repair,New systems,Tune-ups,Thermostats,Duct work,Heat pumps', emg: 'No heat when it\'s freezing,No AC in extreme heat,Burning smell from the unit|Water leaking from the unit' },
  roofing: { name: 'Roofing', jobs: 'Roof repair,Roof replacement,Leaks,Storm damage,Inspections,Gutters', emg: 'Water coming into the house,Storm left the roof open,Tree on the roof|Missing shingles after a storm' },
  electrician: { name: 'Electrical', jobs: 'Outlets and switches,Panel upgrades,Lighting,Wiring,EV chargers,Ceiling fans,Generators', emg: 'Sparks or a burning smell,Power out in part of the house,Panel hot or buzzing|Breaker keeps tripping' },
  cleaning: { name: 'Cleaning', jobs: 'House cleaning,Deep cleaning,Move-out cleaning,Office cleaning,Carpet cleaning,Windows', emg: '|Flood or water cleanup,Same-day cleaning needed' },
  other: { name: 'Other', jobs: '', emg: '|Someone is stuck or unsafe,Damage getting worse right now' },
};
const split = (x, on) => String(x || '').split(',').filter(Boolean).map((t) => ({ t, on }));
export function tradeDefaults(k) {
  const d = TRADE_LIST[k] || TRADE_LIST.other, [a, b] = d.emg.split('|');
  return { jobs: split(d.jobs, true), emg: [...split(a, true), ...split(b, false)] };
}
