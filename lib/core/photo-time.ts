// Ported from LifePath lib/photo-time.ts @ f664ba8
/** Display local capture times without changing the stored value or timezone. */
export function photoTime(time:string|null|undefined){if(!time)return '';const match=/^([01]\d|2[0-3]):([0-5]\d)/.exec(time);if(!match)return '';const hour=Number(match[1]);return `${hour%12||12}:${match[2]} ${hour>=12?'PM':'AM'}`;}
