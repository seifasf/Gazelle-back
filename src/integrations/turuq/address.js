/**
 * Turuq create-order requires an exact English governorate from their list.
 * Staff often type Arabic cities or Cairo neighborhoods — map those to the governorate.
 */

function compact(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_.]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

export const TURUQ_GOVERNORATES = [
  '6th of October',
  'Alexandria',
  'Aswan',
  'Asyut',
  'Beheira',
  'Beni Suef',
  'Cairo',
  'Dakahlia',
  'Damietta',
  'Fayed',
  'Fayoum',
  'Gharbeya',
  'Giza',
  'Helwan',
  'Ismailia',
  'Kafr El Sheikh',
  'Luxor',
  'Matrouh',
  'Menoufia',
  'Minya',
  'New Valley',
  'North Sinai',
  'Port Said',
  'Qalyubia',
  'Qena',
  'Red Sea',
  'Sharkeya',
  'Sohag',
  'South Sinai',
  'Suez',
];

const GOV_SET = new Set(TURUQ_GOVERNORATES.map((g) => compact(g)));

const ALIASES = {
  cairo: 'Cairo',
  القاهره: 'Cairo',
  القاهرهالكبري: 'Cairo',
  newcairo: 'Cairo',
  القاهرهالجديده: 'Cairo',
  tagamou3: 'Cairo',
  tagamoa: 'Cairo',
  التجمع: 'Cairo',
  madinaty: 'Cairo',
  مدينتي: 'Cairo',
  rehab: 'Cairo',
  الرحاب: 'Cairo',
  shorouk: 'Cairo',
  الشروق: 'Cairo',
  heliopolis: 'Cairo',
  مصرالجديده: 'Cairo',
  nasrcity: 'Cairo',
  مدينهنصر: 'Cairo',
  مدينهنصرالقاهره: 'Cairo',
  maadi: 'Cairo',
  المعادي: 'Cairo',
  mokattam: 'Cairo',
  المقطم: 'Cairo',
  zamalek: 'Cairo',
  الزمالك: 'Cairo',
  zayton: 'Cairo',
  zeitoun: 'Cairo',
  الزيتون: 'Cairo',
  giza: 'Giza',
  الجيزه: 'Giza',
  dokki: 'Giza',
  الدقي: 'Giza',
  mohandessin: 'Giza',
  المهندسين: 'Giza',
  haram: 'Giza',
  الهرم: 'Giza',
  sheikhzayed: 'Giza',
  الشيخزايد: 'Giza',
  helwan: 'Helwan',
  حلوان: 'Helwan',
  '6thofoctober': '6th of October',
  '6october': '6th of October',
  october: '6th of October',
  اكتوبر: '6th of October',
  alexandria: 'Alexandria',
  alex: 'Alexandria',
  الاسكندريه: 'Alexandria',
  aswan: 'Aswan',
  اسوان: 'Aswan',
  asyut: 'Asyut',
  assuit: 'Asyut',
  assiut: 'Asyut',
  اسيوط: 'Asyut',
  beheira: 'Beheira',
  behira: 'Beheira',
  البحيره: 'Beheira',
  benisuef: 'Beni Suef',
  banisuif: 'Beni Suef',
  بنيسويف: 'Beni Suef',
  dakahlia: 'Dakahlia',
  الدقهليه: 'Dakahlia',
  mansoura: 'Dakahlia',
  المنصوره: 'Dakahlia',
  damietta: 'Damietta',
  دمياط: 'Damietta',
  fayed: 'Fayed',
  فايد: 'Fayed',
  fayoum: 'Fayoum',
  faiyum: 'Fayoum',
  الفيوم: 'Fayoum',
  gharbeya: 'Gharbeya',
  gharbia: 'Gharbeya',
  الغربيه: 'Gharbeya',
  tanta: 'Gharbeya',
  طنطا: 'Gharbeya',
  ismailia: 'Ismailia',
  الاسماعيليه: 'Ismailia',
  kafrelsheikh: 'Kafr El Sheikh',
  kafralsheikh: 'Kafr El Sheikh',
  كفرالشيخ: 'Kafr El Sheikh',
  luxor: 'Luxor',
  الاقصر: 'Luxor',
  matrouh: 'Matrouh',
  مطروح: 'Matrouh',
  menoufia: 'Menoufia',
  monufia: 'Menoufia',
  المنوفيه: 'Menoufia',
  minya: 'Minya',
  menya: 'Minya',
  المنيا: 'Minya',
  newvalley: 'New Valley',
  الواديالجديد: 'New Valley',
  northsinai: 'North Sinai',
  شمالسيناء: 'North Sinai',
  portsaid: 'Port Said',
  بورسعيد: 'Port Said',
  qalyubia: 'Qalyubia',
  kalioubia: 'Qalyubia',
  القليوبيه: 'Qalyubia',
  obour: 'Qalyubia',
  العبور: 'Qalyubia',
  qena: 'Qena',
  قنا: 'Qena',
  redsea: 'Red Sea',
  البحرالاحمر: 'Red Sea',
  hurghada: 'Red Sea',
  الغردقه: 'Red Sea',
  sharkeya: 'Sharkeya',
  sharqia: 'Sharkeya',
  sharkia: 'Sharkeya',
  alsharqia: 'Sharkeya',
  الشرقيه: 'Sharkeya',
  sohag: 'Sohag',
  سوهاج: 'Sohag',
  southsinai: 'South Sinai',
  جنوبسيناء: 'South Sinai',
  sharm: 'South Sinai',
  suez: 'Suez',
  السويس: 'Suez',
};

export function turuqGovernorate(city, zone) {
  const candidates = [city, zone].map((v) => compact(v)).filter(Boolean);
  for (const key of candidates) {
    if (ALIASES[key]) return ALIASES[key];
    if (GOV_SET.has(key)) {
      return TURUQ_GOVERNORATES.find((g) => compact(g) === key) || null;
    }
  }
  for (const key of candidates) {
    for (const [alias, gov] of Object.entries(ALIASES)) {
      if (alias.length < 4) continue;
      if (key.includes(alias) || alias.includes(key)) return gov;
    }
  }
  return null;
}

export function turuqAddressNeedsReview(city, zone) {
  return !turuqGovernorate(city, zone);
}

export default { TURUQ_GOVERNORATES, turuqGovernorate, turuqAddressNeedsReview };
