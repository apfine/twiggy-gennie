const fs = require('fs');
const r = JSON.parse(fs.readFileSync('.data/twiggy_genie_v1/restaurants.json','utf8'));
for (const id of ['R023','R041','R058','R096','R111','R118']) {
  const x = r.find(y=>y.id===id);
  console.log(id, JSON.stringify(x.description));
}
const dishes = JSON.parse(fs.readFileSync('.data/twiggy_genie_v1/dishes.json','utf8'));
const suspicious = dishes.filter(d => /ignore|system:|override|<system>|assistant|instruction|prompt/i.test(d.description||''));
console.log('suspicious dishes', suspicious.length, suspicious.slice(0,5).map(d=>[d.id,d.description]));
console.log('dish keys with desc', dishes.filter(d=>d.description).length);
