const madridDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone:"Europe/Madrid", year:"numeric", month:"2-digit", day:"2-digit"
});
const madridClock = new Intl.DateTimeFormat("en-GB", {
  timeZone:"Europe/Madrid", hour:"2-digit", minute:"2-digit", hourCycle:"h23"
});

const DAY_MINUTES = 24 * 60;
const MINUTE_MS = 60 * 1000;

function clockMinute(hhmm) {
  const [hours, minutes] = hhmm.split(":").map(Number);
  return hours * 60 + minutes;
}

/* The order has an explicit local civil date. Pin the countdown to that date,
   including stops on the far side of the SIM+ 03:00 service-day boundary. */
function madridMidnight(date) {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  return utcMidnight - clockMinute(madridClock.format(utcMidnight)) * MINUTE_MS;
}

export function previousDateKey(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MINUTES * MINUTE_MS)
    .toISOString().slice(0, 10);
}

export function civilMadrid(now) {
  return { date:madridDate.format(now), minute:clockMinute(madridClock.format(now)) };
}

export function suppressedCirculations(circulars, date, service) {
  return new Set(circulars.flatMap(circular => (circular.circulaciones_suprimidas || [])
    .filter(block => block.fecha === date && block.servicio === Number(service))
    .flatMap(block => block.circulaciones)));
}

export function circularLIT(S, circulation, now = new Date(), { preview = false } = {}) {
  const circulars = S.tornsSources?.circulars || [];
  const service = S.operationalService;
  const date = service?.dateKey?.split("/").reverse().join("-");
  if (date && suppressedCirculations(circulars, date, service.rawCode).has(circulation)) return false;

  const nowMs = now.getTime();
  const ordered = [...circulars].sort((a, b) => b.prioridad - a.prioridad);
  for (const circular of ordered) {
    for (const schedule of circular.itinerarios || []) {
      if (schedule.circulacion !== circulation) continue;
      const startOfDay = madridMidnight(schedule.fecha_civil);
      let previous = -1;
      const times = schedule.paradas.map((stop, index) => {
        let minute = clockMinute(stop.hora);
        while (minute < previous) minute += DAY_MINUTES;
        previous = minute;
        return {
          stop_id:stop.estacion, parent_station:stop.estacion, stop_name:stop.nombre,
          stop_sequence:index + 1, departure_time:`${stop.hora}:00`, arrival_time:`${stop.hora}:00`,
          scheduled_ms:startOfDay + minute * MINUTE_MS
        };
      });
      /* The live feed may show a train before departure or with a delay. The
         civil date and this window distinguish reuse of a circulation code. */
      const withinWindow = nowMs >= times[0].scheduled_ms - 30 * MINUTE_MS && nowMs <= times.at(-1).scheduled_ms + 120 * MINUTE_MS;
      const sameService = circular.aplicacion?.fechas_por_servicio?.[date] === schedule.servicio && Number(service?.rawCode) === schedule.servicio;
      if (!withinWindow && !(preview && sameService)) continue;
      return { trip:{ trip_short_name:circulation, service_id:String(schedule.servicio), circular_document:circular.documento, line:schedule.linea }, times };
    }
  }
  return null;
}
