/** Great-circle distance in km. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

/** Rough road distance: straight line x 1.3, until a routing API (Google Distance Matrix) is wired in. */
export const roadKm = (lat1: number, lng1: number, lat2: number, lng2: number) => haversineKm(lat1, lng1, lat2, lng2) * 1.3;

/** Rough ETA at an average Accra traffic speed of 25 km/h. */
export const etaMinutes = (km: number) => Math.max(3, Math.round((km / 25) * 60));

/** Zone lookup. One zone at launch; add polygons or H3 cells per city later. */
export function zoneFor(_lat: number, _lng: number): string {
  return 'accra';
}
