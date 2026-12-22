import { readFileSync } from "node:fs";
const R = JSON.parse(readFileSync(".data/twiggy_genie_v1/restaurants.json", "utf8"));
const D = JSON.parse(readFileSync(".data/twiggy_genie_v1/dishes.json", "utf8"));
const rmap = new Map(R.map((r: any) => [r.id, r]));
const byId = (id: string) => D.find((d: any) => d.id === id);
const showR = (id: string) => {
  const r: any = rmap.get(id);
  console.log("R", JSON.stringify(r));
  console.log("  dishes", D.filter((d: any) => d.restaurant_id === id).map((d: any) => `${d.id}:${d.name}[${d.veg_type}${d.jain_friendly ? "/j" : ""} sp${d.spice_level} al:${d.allergens.join("+")} ₹${d.price} prep${d.prep_minutes} r${d.rating}]`).join(" | "));
};
for (const id of ["R001", "R002", "R013", "R017", "R023", "R059", "R109", "R120"]) showR(id);
console.log("D sample", JSON.stringify(byId("D0001")), JSON.stringify(byId("D0002")), JSON.stringify(byId("D0005")));
for (const d of D) {
  if (/paneer butter masala|groundnut chikki|fish fry|paneer biryani|chicken biryani/i.test(d.name)) {
    console.log("match", d.id, d.name, d.veg_type, d.jain_friendly, d.allergens, d.price, d.restaurant_id, rmap.get(d.restaurant_id)?.city);
  }
}
const cityCuisine: Record<string, Record<string, number>> = {};
for (const r of R) {
  cityCuisine[r.city] ??= {};
  cityCuisine[r.city][r.cuisine] = (cityCuisine[r.city][r.cuisine] ?? 0) + 1;
}
console.log("cityCuisine", JSON.stringify(cityCuisine));
console.log("keys", Object.keys(R[0]), Object.keys(D[0]));
// city default coords & count of open restaurants per city
const coords: Record<string, any> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};
function hav(a: any, b: any) {
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}
// closest open restaurants to defaults
for (const [city, c] of Object.entries(coords)) {
  const list = R.filter((r: any) => r.city === city && r.is_open).map((r: any) => ({ id: r.id, name: r.name, cuisine: r.cuisine, km: +hav(c, r).toFixed(2) })).sort((a: any, b: any) => a.km - b.km).slice(0, 4);
  console.log(city, JSON.stringify(list));
}
