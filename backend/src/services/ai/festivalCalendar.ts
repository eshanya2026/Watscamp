import { DateTime } from 'luxon';

// Tamil Nadu Government Gazette: 2026 (No. 721) and 2027 (No. 437).
// https://stationeryprinting.tn.gov.in/extraordinary/2025/721_Ex_II_1_2025.pdf
// https://stationeryprinting.tn.gov.in/extraordinary/2026/437_Ex_II_1_2026.pdf
// Additional observances use the Chennai Tamil panchangam unless indicated otherwise.
// https://www.drikpanchang.com/tamil/tamil-calendar.html?geoname-id=1264527&year=2026
// https://www.drikpanchang.com/tamil/tamil-calendar.html?geoname-id=1264527&year=2027
const festivals = [
  // Pongal sequence follows the Tamil Nadu holiday dates and local observance.
  { name: 'Bhogi', aliases: /\bbhogi(?: pandigai)?\b|போகி(?: பண்டிகை)?/i, dates: ['2026-01-14', '2027-01-14'] },
  { name: 'Mattu Pongal', aliases: /\bmaattu pongal\b|\bmattu pongal\b|மாட்டுப்? பொங்கல்/i, dates: ['2026-01-16', '2027-01-16'] },
  { name: 'Kaanum Pongal', aliases: /\bkaa?num pongal\b|காணும் பொங்கல்/i, dates: ['2026-01-17', '2027-01-17'] },
  { name: 'Masi Magam', aliases: /\bmaasi magam\b|\bmasi magam\b|மாசி மகம்/i, dates: ['2026-03-03', '2027-02-20'] },
  { name: 'Karadaiyan Nombu', aliases: /\bkaradaiyan no[nm]bu\b|காரடையான் நோன்பு/i, dates: ['2026-03-14', '2027-03-15'] },
  { name: 'Panguni Uthiram', aliases: /\bpanguni ut(?:h|th)iram\b|பங்குனி உத்திரம்/i, dates: ['2026-04-01', '2027-03-22'] },
  { name: 'Chitra Pournami', aliases: /\bchi(?:tra|thirai) pournami\b|சித்திரை பெளர்ணமி|சித்ரா பௌர்ணமி|சித்திரை பௌர்ணமி/i, dates: ['2026-05-01', '2027-04-20'] },
  { name: 'Vaikasi Visakam', aliases: /\bvaikasi visa[kg]am\b|வைகாசி விசாகம்/i, dates: ['2026-05-30', '2027-05-20'] },
  { name: 'Aadi Perukku', aliases: /\baa?di\s*perukku\b|ஆடிப்?\s*பெருக்கு/i, dates: ['2026-08-03', '2027-08-03'] },
  { name: 'Aadi Amavasai', aliases: /\baa?di amavasai\b|ஆடி அமாவாசை/i, dates: ['2026-08-12', '2027-08-02'] },
  { name: 'Aadi Pooram', aliases: /\baa?di pooram\b|\bandal jayanthi\b|ஆடிப்?\s*பூரம்/i, dates: ['2026-08-14', '2027-08-05'] },
  { name: 'Soorasamharam', aliases: /\bsoora\s*samharam\b|சூரசம்ஹாரம்|சூரசங்காரம்/i, dates: ['2026-11-15', '2027-11-04'] },
  { name: 'Karthigai Deepam', aliases: /\b(?:thiru\s*)?ka{1,2}rth(?:ig|ik)ai deepam\b|(?:திருக்)?கார்த்திகை தீபம்/i, dates: ['2026-11-24', '2027-12-11'] },
  { name: 'Pongal', aliases: /\b(?:(?:thai|surya) )?pongalk?\b|(?:தைப்? |சூரியப்? )?பொங்கல்/i, dates: ['2026-01-15', '2027-01-15'] },
  { name: 'Thiruvalluvar Day', aliases: /\bthiruvalluvar (?:day|dinam)\b/i, dates: ['2026-01-16', '2027-01-16'] },
  { name: 'Uzhavar Thirunal', aliases: /\buzhavar thirunal\b/i, dates: ['2026-01-17', '2027-01-17'] },
  { name: 'Thai Poosam', aliases: /\bthai\s*p(?:oo|u)sam\b|தைப்?\s*பூசம்/i, dates: ['2026-02-01', '2027-01-22'] },
  { name: 'Ugadi', aliases: /\bugadi\b|\byugadi\b|\btelugu new year\b/i, dates: ['2026-03-19', '2027-04-07'] },
  { name: 'Eid al-Fitr', aliases: /\b(?:ramzan|ramadan) eid\b|\b(?:eid|idu)[ -]?(?:al[ -])?fitr\b|\bramzan\b/i, dates: ['2026-03-21', '2027-03-10'] },
  { name: 'Mahaveer Jayanthi', aliases: /\bmahav(?:eer|ir) jayan?thi?\b/i, dates: ['2026-03-31', '2027-04-19'] },
  { name: 'Good Friday', aliases: /\bgood friday\b/i, dates: ['2026-04-03', '2027-03-26'] },
  { name: 'Tamil New Year', aliases: /\btamil new year\b|\bputhandu\b|தமிழ்ப்? புத்தாண்டு|புத்தாண்டு/i, dates: ['2026-04-14', '2027-04-14'] },
  { name: 'Bakrid', aliases: /\bbakrid\b|\beid[ -](?:al[ -])?adha\b/i, dates: ['2026-05-28', '2027-05-17'] },
  { name: 'Muharram', aliases: /\bmuharram\b|\bashura\b/i, dates: ['2026-06-26', '2027-06-15'] },
  { name: 'Milad-un-Nabi', aliases: /\bmilad[ -](?:un[ -])?nabi\b|\bmawlid\b/i, dates: ['2026-08-26', '2027-08-15'] },
  { name: 'Krishna Jayanthi', aliases: /\bkrishna jayanthi\b|\bjanmashtami\b|\bgokulashtami\b/i, dates: ['2026-09-04', '2027-08-25'] },
  { name: 'Vinayakar Chathurthi', aliases: /\b(?:vinayak(?:ar|a)?|ganesh) ch[ae]t(?:h)?urthi?\b|விநாயகர் சதுர்த்தி/i, dates: ['2026-09-14', '2027-09-04'] },
  { name: 'Ayutha Pooja', aliases: /\bayu(?:d|t)ha puja\b|\bayu(?:d|t)ha pooja\b/i, dates: ['2026-10-19', '2027-10-08'] },
  { name: 'Vijaya Dasami', aliases: /\bvijaya\s*da[sz]h?ami\b|\bdussehra\b/i, dates: ['2026-10-20', '2027-10-09'] },
  { name: 'Diwali', aliases: /\b(?:diwali|deepavali)\b|தீபாவளி/i, dates: ['2026-11-08', '2027-10-28'] },
] as const;

const christmas = { name: 'Christmas', aliases: /\bchristmas\b/i };

export function festivalCalendar(message: string, today: DateTime) {
  const matches = [...festivals, christmas].flatMap((festival) => {
    return [...message.matchAll(new RegExp(festival.aliases.source, 'gi'))]
      .map((match) => ({ festival, start: match.index, end: match.index + match[0].length }));
  });
  // A specific name such as Mattu Pongal takes precedence over its embedded Pongal match.
  const specificMatches = matches.filter((match) => !matches.some((other) =>
    other !== match && other.start <= match.start && other.end >= match.end
    && (other.start < match.start || other.end > match.end),
  ));
  const [festival, ...otherFestivals] = new Set(specificMatches.map((match) => match.festival));
  if (!festival || otherFestivals.length) return undefined;
  const dates = 'dates' in festival
    ? festival.dates
    : [today.year - 1, today.year, today.year + 1].map((year) => `${year}-12-25`);
  const isoToday = today.toISODate() ?? '';
  return {
    festival: festival.name,
    region: 'Tamil Nadu',
    date: dates.find((date) => date.startsWith(`${today.year}-`)),
    previousDate: [...dates].reverse().find((date) => date < isoToday),
    upcomingDate: dates.find((date) => date >= isoToday),
    nextYearDate: dates.find((date) => date.startsWith(`${today.year + 1}-`)),
    dates,
  };
}
