export const MODULE_VERSION = "3.65.2";
import { getTripBundle } from "./gtfs-3.63.0.js";
import {
  countdownState,
  formatCountdown,
  formatDeparture,
  resolveGtfsMinuteTimestamp
} from "./time-3.55.0.js";
import {
  locateOperationalTarget,
  parentCode
} from "./operations-3.55.0.js";
import {
  cachedPlatform,
  clearPlatform,
  fetchIsicStation,
  fixedPlatformFor,
  fallbackPlatformFor,
  suppressPlatformFor,
  matchContextToRows,
  normalizePlatformValue,
  rememberPlatform
} from "./isic-3.55.0.js";
import { renderDelayStatus } from "./plastic-3.64.0.js";
import { cycleForCirculation, cycleUnit } from "./cycles-data-3.56.0.js";
import { displayTurnFor, effectiveServiceReference } from "./turns-3.55.0.js";
import { operationalMinute, rawTurnFromResolved } from "./torns-data-3.55.0.js";

const MANUAL_SCROLL_HOLD_MS = 2500;
const LIT_PLATFORM_NEAR_MS = 10000;
const LIT_PLATFORM_FAR_MS = 10000;
const LIT_PLATFORM_NEAR_COUNT = 3;
const LIT_PLATFORM_FAR_COUNT = 1;
const LIT_COUNTDOWN_RED_SECONDS = 10;
const SVG_NS = "http://www.w3.org/2000/svg";

/*
 * El indicador móvil de LIT conserva velocidad lineal constante, pero desde
 * Beta 3.10.0 circula al doble de velocidad que en 3.8.0. El número de líneas
 * de interestación solo modifica la duración total del recorrido, nunca la
 * velocidad del triángulo.
 */
const PLASTIC_ARROW_REFERENCE_MS = 2500;
const LIT_REFERENCE_TRAVEL_PX = 36;
const LIT_POINTER_SPEED_MULTIPLIER = 2;
const LIT_POINTER_SPEED_PX_PER_SECOND =
  (LIT_REFERENCE_TRAVEL_PX / (PLASTIC_ARROW_REFERENCE_MS / 1000)) *
  LIT_POINTER_SPEED_MULTIPLIER;

const $ = selector => document.querySelector(selector);

let movingPointerLayer = null;
let movingPointerAnimation = null;
let movingPointerKey = "";
let onOpenCirculationHandler = null;
let nextNavigationSignature = "";

function stationName(stop) {
  return String(stop?.stop_name || stop?.stop_id || "")
    .toLocaleUpperCase("ca-ES");
}

function stationCode(stop) {
  return parentCode(stop);
}

function setPlatformCode(item, code, platform = null) {
  const cell = item?.querySelector?.(".platform-code");
  if (!cell) return;

  const base = cell.querySelector(".platform-base");
  const slot = cell.querySelector(".platform-slot");
  const normalized = normalizePlatformValue(platform);
  if (base) base.textContent = code || "";
  if (slot) slot.textContent = normalized === null ? "" : String(normalized);
  cell.dataset.platform = normalized === null ? "" : String(normalized);
}


function parityOf(train) {
  const last = Number(String(train?.circulation || "").slice(-1));
  return Number.isFinite(last) && last % 2 === 0 ? "even" : "odd";
}

function segmentData(S, from, to) {
  return (S.network?.segments || []).find(segment =>
    (segment.from === from && segment.to === to) ||
    (segment.from === to && segment.to === from)
  ) || null;
}

function signalingData(S, from, to) {
  return (S.signaling?.segments || []).find(segment =>
    (segment.from === from && segment.to === to) ||
    (segment.from === to && segment.to === from)
  ) || null;
}

function itemVisible(item, context) {
  if (typeof item === "string") return true;
  if (!item || typeof item !== "object") return false;

  if (item.parity && item.parity !== context.parity) return false;
  if (item.from && item.from !== context.from) return false;
  if (item.to && item.to !== context.to) return false;
  if (item.line && item.line !== context.line) return false;

  return true;
}

function itemText(item) {
  return typeof item === "string" ? item : String(item?.text || "");
}

function collectTechnicalLines(segment, signaling, context) {
  if (!segment && !signaling) return [];

  const lines = [];

  if (segment?.grade || segment?.length) {
    lines.push({
      type: "geometry",
      text: [segment.grade, segment.length].filter(Boolean).join(" ")
    });
  }

  for (const item of segment?.technical || []) {
    if (!itemVisible(item, context)) continue;
    const text = itemText(item);
    if (text) lines.push({ type: "technical", text });
  }

  /* La senyalització és sempre l'última fila de la interestació. */
  const signalText = context.parity === "odd"
    ? signaling?.odd
    : signaling?.even;
  if (signalText) lines.push({ type:"signaling", text:String(signalText) });

  return lines;
}

function createPointerSvg({ moving = false, delayed = false } = {}) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 18 18");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("pointer-marker");
  if (moving) svg.classList.add("moving");
  if (delayed) svg.classList.add("delayed");

  const polygon = document.createElementNS(SVG_NS, "polygon");

  /*
   * Geometría estrictamente equilátera. Con lado 14, la altura es
   * 14·√3/2 = 12,124355..., por lo que los tres ángulos son 60°.
   */
  if (moving) {
    /* En marcha: triángulo equilátero de contorno apuntando hacia abajo. */
    polygon.setAttribute("points", "2,2 16,2 9,14.12435565");
    polygon.setAttribute("fill", "none");
  } else {
    /* Estacionado: triángulo equilátero relleno apuntando hacia la derecha. */
    polygon.setAttribute("points", "2,2 14.12435565,9 2,16");
    polygon.setAttribute("fill", "currentColor");
  }

  polygon.setAttribute("stroke", "currentColor");
  polygon.setAttribute("stroke-width", "1.8");
  polygon.setAttribute("stroke-linejoin", "miter");
  polygon.setAttribute("shape-rendering", "geometricPrecision");

  svg.appendChild(polygon);
  return svg;
}

function clearStationPointers() {
  document.querySelectorAll(".lit-item .pointer").forEach(cell => {
    cell.replaceChildren();
  });
}

function removeMovingPointer() {
  movingPointerAnimation?.cancel();
  movingPointerAnimation = null;
  movingPointerLayer?.remove();
  movingPointerLayer = null;
  movingPointerKey = "";
}

function setStationaryPointer(item, delayed) {
  removeMovingPointer();
  clearStationPointers();

  const cell = item?.querySelector(".pointer");
  if (!cell) return;
  cell.replaceChildren(createPointerSvg({ moving: false, delayed }));
}

function movingPointerGeometry(targetIndex) {
  const route = $("#litRoute");
  if (!route) return null;

  const targetCell = document.querySelector(
    `.lit-item[data-i="${targetIndex}"] .pointer`
  );

  const fromIndex = Math.max(0, targetIndex - 1);
  const fromCell = document.querySelector(
    `.lit-item[data-i="${fromIndex}"] .pointer`
  );

  if (!targetCell || !fromCell) return null;

  const routeRect = route.getBoundingClientRect();
  const fromRect = fromCell.getBoundingClientRect();
  const targetRect = targetCell.getBoundingClientRect();

  const startX = fromRect.left + fromRect.width / 2 - routeRect.left;
  const startY = fromRect.top + fromRect.height / 2 - routeRect.top;
  const endY = targetRect.top + targetRect.height / 2 - routeRect.top;

  return {
    route,
    fromIndex,
    startX,
    startY,
    distance: endY - startY
  };
}

function setMovingPointer(targetIndex, delayed) {
  clearStationPointers();

  const geometry = movingPointerGeometry(targetIndex);
  if (!geometry) {
    removeMovingPointer();
    return;
  }

  const roundedDistance = Math.round(geometry.distance * 10) / 10;
  const key = `${geometry.fromIndex}:${targetIndex}:${roundedDistance}`;

  if (movingPointerLayer && movingPointerKey === key) {
    movingPointerLayer
      .querySelector(".pointer-marker")
      ?.classList.toggle("delayed", delayed);
    return;
  }

  removeMovingPointer();

  const layer = document.createElement("div");
  layer.className = "lit-moving-pointer";
  layer.setAttribute("aria-hidden", "true");
  layer.style.left = `${geometry.startX}px`;
  layer.style.top = `${geometry.startY}px`;

  const marker = createPointerSvg({ moving: true, delayed });
  layer.appendChild(marker);
  geometry.route.appendChild(layer);

  movingPointerLayer = layer;
  movingPointerKey = key;

  const distance = Math.max(0, geometry.distance);
  const duration = Math.max(
    350,
    (distance / LIT_POINTER_SPEED_PX_PER_SECOND) * 1000
  );

  if (distance <= 0 || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
    marker.style.transform = `translate3d(0, ${distance}px, 0)`;
    return;
  }

  movingPointerAnimation = marker.animate(
    [
      { transform: "translate3d(0, 0, 0)" },
      { transform: `translate3d(0, ${distance}px, 0)` }
    ],
    {
      duration,
      easing: "linear",
      fill: "none",
      iterations: Infinity
    }
  );
}

function createStationItem(S, stop, nextStop, index, isLast) {
  const item = document.createElement("article");
  item.className = "lit-item";
  item.dataset.i = String(index);
  item.dataset.code = parentCode(stop);

  const main = document.createElement("div");
  main.className = "lit-main-row";

  const pointer = document.createElement("div");
  pointer.className = "pointer";

  const time = document.createElement("div");
  time.className = "time";
  time.textContent = formatDeparture(stop.departure_time || stop.arrival_time);

  const name = document.createElement("div");
  name.className = "station-name";
  name.textContent = stationName(stop);

  const count = document.createElement("div");
  count.className = "count";

  main.append(pointer, time, name, count);
  item.appendChild(main);

  const sub = document.createElement("div");
  sub.className = "lit-sub-row";

  const pointerSpacer = document.createElement("div");

  const platform = document.createElement("div");
  platform.className = "platform-code";
  const platformInner = document.createElement("span");
  platformInner.className = "platform-code-inner";
  const platformBase = document.createElement("span");
  platformBase.className = "platform-base";
  platformBase.textContent = stationCode(stop);
  const platformSlot = document.createElement("span");
  platformSlot.className = "platform-slot";
  platformInner.append(platformBase, platformSlot);
  platform.appendChild(platformInner);

  const technical = document.createElement("div");
  technical.className = "technical";

  if (!isLast && nextStop) {
    const from = parentCode(stop);
    const to = parentCode(nextStop);
    const segment = segmentData(S, from, to);
    const signaling = signalingData(S, from, to);
    const context = {
      from,
      to,
      parity: parityOf(S.selected),
      line: S.selected?.live?.line || S.selected?.trip?.line || null
    };

    const lines = collectTechnicalLines(segment, signaling, context);

    for (const lineData of lines) {
      const line = document.createElement("div");
      line.className = `inter-line inter-${lineData.type}`;
      line.textContent = lineData.text;
      technical.appendChild(line);
    }

    if (!lines.length) {
      console.warn(`SIM+ LIT: sense dades d'interestació ${from}-${to}`);
    }
  }

  sub.append(pointerSpacer, platform, technical);
  item.appendChild(sub);

  if (!isLast) {
    const separator = document.createElement("div");
    separator.className = "separator";
    item.appendChild(separator);
  }

  return item;
}

export function clearLIT(S) {
  removeMovingPointer();
  $("#litRoute")?.replaceChildren();
  const navigation = $("#litNextNavigation");
  if (navigation) navigation.hidden = true;
  nextNavigationSignature = "";
  if (S.selected) S.selected = null;
}

function displayResolvedTurn(S, circulation, minute = null) {
  const rows = S.turnAssignments?._resolvedTorns?.byCirculation?.get(
    String(circulation || "").toUpperCase()
  ) || [];
  if (!rows.length) return "";
  let row = rows[0];
  if (Number.isFinite(minute)) {
    row = rows.find(candidate =>
      minute >= Number(candidate.activity?.minuto_salida) &&
      minute < Number(candidate.activity?.minuto_llegada)
    ) || [...rows].sort((a, b) =>
      Math.abs(Number(a.activity?.minuto_salida) - minute) -
      Math.abs(Number(b.activity?.minuto_salida) - minute)
    )[0];
  }
  return row?.rawTurn ? `Q${String(row.rawTurn).replace(/^Q/, "")}` : "";
}

function nextCycleMovement(S, circulation) {
  const cycleCode = cycleForCirculation(S, circulation);
  const cycle = S.cycles?.byCode?.get(cycleCode);
  if (!cycle) return { cycleCode, movement:null };
  const index = cycle.movements.findIndex(movement =>
    String(movement?.circulacion || "").toUpperCase() === circulation
  );
  const movement = index >= 0
    ? cycle.movements.slice(index + 1).find(candidate => candidate?.circulacion)
    : null;
  return { cycleCode, movement:movement || null };
}

function nextTurnActivity(S, circulation) {
  const resolved = S.turnAssignments?._resolvedTorns;
  const rawTurn = rawTurnFromResolved(
    resolved,
    circulation,
    new Date(),
    Number(S.config?.serviceDayCutoverHour) || 3
  );
  const turn = rawTurn ? resolved?.byRawTurn?.get(rawTurn) : null;
  if (!turn) return { rawTurn:"", activity:null };
  const activities = [...(turn.contenido || [])]
    .filter(activity => activity?.circulacion)
    .sort((a, b) => Number(a.minuto_salida) - Number(b.minuto_salida));
  const minute = operationalMinute(new Date(), Number(S.config?.serviceDayCutoverHour) || 3);
  let index = activities.findIndex(activity =>
    String(activity.circulacion || "").toUpperCase() === circulation &&
    minute >= Number(activity.minuto_salida) && minute < Number(activity.minuto_llegada)
  );
  if (index < 0) {
    index = activities.findIndex(activity =>
      String(activity.circulacion || "").toUpperCase() === circulation
    );
  }
  return { rawTurn, activity:index >= 0 ? (activities[index + 1] || null) : null };
}

function renderNextNavigation(S) {
  const navigation = $("#litNextNavigation");
  const selected = S.selected;
  if (!navigation || !selected?.circulation) {
    if (navigation) navigation.hidden = true;
    return;
  }

  const circulation = String(selected.circulation).toUpperCase();
  const live = selected.live || S.query?.train || null;
  const byCycle = nextCycleMovement(S, circulation);
  const byTurn = nextTurnActivity(S, circulation);
  const cycleCirculation = String(byCycle.movement?.circulacion || "").toUpperCase();
  const turnCirculation = String(byTurn.activity?.circulacion || "").toUpperCase();
  const cycleMinute = Number(byCycle.movement?.minuto_operativo);
  const nextCycleTurn = displayResolvedTurn(S, cycleCirculation, cycleMinute);
  const nextTurnCycle = cycleForCirculation(S, turnCirculation);
  const currentTurn = live
    ? displayTurnFor(S.turnAssignments, circulation, effectiveServiceReference(S, live.id))
    : (byTurn.rawTurn ? `Q${String(byTurn.rawTurn).replace(/^Q/, "")}` : "");
  const nextTurnUnit = cycleUnit(S, nextTurnCycle);
  const signature = [
    circulation, live?.unit || "", currentTurn, cycleCirculation,
    nextCycleTurn, turnCirculation, nextTurnUnit
  ].join("|");
  if (signature === nextNavigationSignature && !navigation.hidden) return;
  nextNavigationSignature = signature;

  $("#litCurrentUnit").textContent = live?.unit || cycleUnit(S, byCycle.cycleCode) || "—";
  $("#litNextCycleCirculation").textContent = cycleCirculation || "—";
  $("#litNextCycleTurn").textContent = nextCycleTurn;
  $("#litCurrentTurn").textContent = currentTurn || "—";
  $("#litNextTurnCirculation").textContent = turnCirculation || "—";
  $("#litNextTurnUnit").textContent = nextTurnUnit;

  const cycleButton = $("#litNextCycleButton");
  const turnButton = $("#litNextTurnButton");
  cycleButton.disabled = !cycleCirculation;
  cycleButton.dataset.circulation = cycleCirculation;
  turnButton.disabled = !turnCirculation;
  turnButton.dataset.circulation = turnCirculation;
  navigation.hidden = false;
}

export function wireLIT(S, { onOpenCirculation = null } = {}) {
  onOpenCirculationHandler = onOpenCirculation;
  $("#litNextCycleButton")?.addEventListener("click", event => {
    const circulation = event.currentTarget.dataset.circulation || "";
    if (circulation) onOpenCirculationHandler?.(circulation);
  });
  $("#litNextTurnButton")?.addEventListener("click", event => {
    const circulation = event.currentTarget.dataset.circulation || "";
    if (circulation) onOpenCirculationHandler?.(circulation);
  });
}

export async function loadLIT(S, circulation, liveTrain, special = null) {
  if (!circulation || special === false || (!liveTrain?.id && !special)) {
    clearLIT(S);
    return false;
  }

  S.selected = {
    circulation,
    live: liveTrain,
    stops: [],
    lastFollowKey: null,
    manualHoldUntil: 0,
    autoScrolling: false,
    platforms: new Map(),
    platformAttempts: new Map(),
    platformRefreshRunning: false
  };

  const bundle = special || await getTripBundle(S.config.gtfsZipIndexUrl, liveTrain.id, { serviceReference:S.operationalService?.rawCode });

  /* Beta 3.32: si el snapshot vivo desaparece mientras GTFS está cargando,
     seguimos terminando el LIT. Sólo abortamos si el usuario ha cambiado la
     circulación solicitada. */
  if (S.query?.code !== circulation) {
    return false;
  }

  S.selected.trip = bundle.trip;
  S.selected.stops = bundle.times;

  render(S);
  seedKnownPlatforms(S);
  updateCurrent(S, true);
  refreshLITPlatforms(S, { force:true });
  return true;
}

function render(S) {
  const box = $("#litRoute");
  const fragment = document.createDocumentFragment();
  const stops = S.selected?.stops || [];

  removeMovingPointer();
  box.replaceChildren();

  stops.forEach((stop, index) => {
    fragment.appendChild(
      createStationItem(S, stop, stops[index + 1], index, index === stops.length - 1)
    );
  });

  box.appendChild(fragment);
  renderNextNavigation(S);

  if (box.dataset.scrollBound !== "true") {
    box.addEventListener("scroll", () => {
      if (!S.selected || S.selected.autoScrolling) return;
      S.selected.manualHoldUntil = performance.now() + MANUAL_SCROLL_HOLD_MS;
    }, { passive: true });

    box.dataset.scrollBound = "true";
  }
}

function clearOperationalState() {
  document.querySelectorAll(".lit-item").forEach(item => {
    item.classList.remove("current", "moving", "stationed", "delayed-target");

    const time = item.querySelector(".time");
    time?.classList.remove("delayed-text");

    const count = item.querySelector(".count");
    if (count) {
      count.textContent = "";
      count.className = "count";
    }
  });
}

function litCountdown(stop, reference, nowMs) {
  if (!Number.isFinite(stop?.scheduled_ms)) return countdownState(reference, nowMs);
  const diff = stop.scheduled_ms - nowMs;
  return { targetMs:stop.scheduled_ms, diffMs:diff, overdue:diff < 0, seconds:Math.max(0, Math.ceil(diff / 1000)) };
}

export function nextScheduledCountdown(stops, nowMs = Date.now()) {
  for (let index = 0; index < (stops || []).length; index += 1) {
    const stop = stops[index];
    const reference = stop?.departure_time || stop?.arrival_time;
    const targetMs = stop.scheduled_ms ?? resolveGtfsMinuteTimestamp(reference, nowMs);
    if (!Number.isFinite(targetMs) || targetMs <= nowMs) continue;

    return {
      index,
      stop,
      targetMs,
      seconds: Math.max(1, Math.ceil((targetMs - nowMs) / 1000))
    };
  }

  return null;
}

function updateScheduleCountdown(S, nowMs = Date.now()) {
  const stops = S.selected?.stops || [];
  const target = nextScheduledCountdown(stops, nowMs);
  /* En el instante de vencimiento no se conserva ningún 0:00: la cuenta
     siguiente toma el relevo inmediatamente y la anterior queda vacía. */
  if (!target) return;

  const item = document.querySelector(`.lit-item[data-i="${target.index}"]`);
  const count = item?.querySelector(".count");
  if (!count) return;

  count.textContent = formatCountdown(target.seconds);
  count.classList.toggle("red", target.seconds <= LIT_COUNTDOWN_RED_SECONDS);
}


function updateHeaderDelay(S, location) {
  const delay = $("#queryDelay");
  if (!delay) return;

  const delayed = S.selected?.live?.onTime === false;
  if (!delayed || !location || location.final) {
    delay.hidden = true;
    delay.textContent = "";
    return;
  }

  const stop = S.selected?.stops?.[location.targetIndex];
  if (!stop) {
    delay.hidden = true;
    delay.textContent = "";
    return;
  }

  /*
   * Igual que en PLASTIC, +N solo existe si posicionament-dels-trens
   * marca en_hora=false y se expresa exclusivamente en minutos enteros.
   * En marcha usamos la llegada prevista de la estación objetivo; estando
   * estacionado usamos su salida prevista. Así evitamos convertir el tiempo
   * normal de recorrido de la interestación en falso retraso.
   */
  const reference = location.type === "moving"
    ? (stop.arrival_time || stop.departure_time)
    : (stop.departure_time || stop.arrival_time);
  const state = litCountdown(stop, reference, Date.now());

  if (!state) {
    delay.hidden = true;
    delay.textContent = "";
    return;
  }

  const minutes = Math.max(0, Math.floor(Math.max(0, -state.diffMs) / 60000));
  delay.textContent = `+${minutes}`;
  delay.hidden = false;
}

function maybeAutoScroll(S, location, force) {
  if (!S.selected || !location) return;

  const view = $("#view-lit");

  /*
   * Regla operativa Beta 3.16.0:
   * - estacionado: la estación actual queda arriba;
   * - circulando: queda arriba la estación que el tren acaba de dejar.
   *
   * locateOperationalTarget() señala, en marcha, la PRÓXIMA estación. Por
   * eso el ancla visual es targetIndex - 1. El triángulo móvil mantiene su
   * lógica propia y sigue representando la interestación hacia targetIndex.
   */
  const followIndex = location.type === "moving"
    ? Math.max(0, Number(location.targetIndex) - 1)
    : Number(location.targetIndex);

  const item = document.querySelector(`.lit-item[data-i="${followIndex}"]`);
  if (!view || !item || !Number.isInteger(followIndex)) return;

  if (!force && performance.now() < (S.selected.manualHoldUntil || 0)) return;

  const key = `${location.type}:${location.targetIndex}:anchor:${followIndex}`;
  if (!force && key === S.selected.lastFollowKey) return;

  S.selected.autoScrolling = true;
  S.selected.lastFollowKey = key;

  /*
   * No usamos scrollIntoView: en Safari/iOS puede escoger el viewport de la
   * página en vez del contenedor interno de LIT. Calculamos directamente el
   * scrollTop del #view-lit para colocar el ancla justo debajo del carrusel.
   */
  const placeAtTop = () => {
    if (!S.selected || S.selected.lastFollowKey !== key) return;
    const viewRect = view.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const status = $("#litDelayStatus");
    const statusStyle = status ? getComputedStyle(status) : null;
    const statusHeight = status
      ? status.getBoundingClientRect().height +
        (Number.parseFloat(statusStyle?.marginBottom) || 0)
      : 0;
    const top = Math.max(
      0,
      view.scrollTop + itemRect.top - viewRect.top - statusHeight
    );
    view.scrollTop = top;
  };

  placeAtTop();
  requestAnimationFrame(() => {
    placeAtTop();
    requestAnimationFrame(() => {
      placeAtTop();
      if (S.selected && S.selected.lastFollowKey === key) {
        S.selected.autoScrolling = false;
      }
    });
  });
}

function estimateDelayAdjustmentMinutes(S, nowMs = Date.now()) {
  const live = S.selected?.live;
  if (live?.onTime !== false) return 0;

  const location = locateOperationalTarget(S.selected?.stops || [], live);
  if (!location || location.final) return 0;
  const stop = S.selected.stops[location.targetIndex];
  if (!stop) return 0;

  const reference = location.type === "moving"
    ? (stop.arrival_time || stop.departure_time)
    : (stop.departure_time || stop.arrival_time);
  const state = litCountdown(stop, reference, nowMs);
  if (!state) return 0;
  return Math.max(0, -state.diffMs / 60000);
}

function applySelectedPlatform(S, index, platform, source = "isic") {
  const normalized = normalizePlatformValue(platform);
  if (!S.selected || normalized === null) return;
  S.selected.platforms.set(index, {
    platform:normalized,
    source,
    confirmedAt:Date.now()
  });
  const stop = S.selected.stops[index];
  const item = document.querySelector(`.lit-item[data-i="${index}"]`);
  setPlatformCode(item, parentCode(stop), normalized);
}

function clearSelectedPlatform(S, index) {
  if (!S.selected) return;
  const existing = S.selected.platforms.get(index);
  if (existing?.source === "fixed") return;
  S.selected.platforms.delete(index);
  const stop = S.selected.stops[index];
  const item = document.querySelector(`.lit-item[data-i="${index}"]`);
  setPlatformCode(item, parentCode(stop), null);
}

function seedKnownPlatforms(S) {
  if (!S.selected?.stops?.length || !S.selected?.live) return;

  const stops = S.selected.stops;
  const live = S.selected.live;
  const effectiveOrigin = parentCode(stops[0]);
  const effectiveDestination = parentCode(stops[stops.length - 1]);

  stops.forEach((stop, index) => {
    const station = parentCode(stop);
    const context = {
      line:live.line,
      circulation:live.circulation,
      ascending:Boolean(live.ascending),
      station,
      effectiveOrigin,
      effectiveDestination,
      isOrigin:index === 0,
      isFinal:index === stops.length - 1
    };

    const fixed = fixedPlatformFor(context);
    if (fixed) {
      rememberPlatform(live.id, station, fixed.platform, "fixed", { circulation:live.circulation });
      applySelectedPlatform(S, index, fixed.platform, "fixed");
      return;
    }

    if (suppressPlatformFor(context)) {
      clearSelectedPlatform(S, index);
      return;
    }

    const cached = cachedPlatform(live.id, station, S.config.isic?.staleMs || 30000);
    if (normalizePlatformValue(cached?.platform) !== null) {
      applySelectedPlatform(S, index, cached.platform, cached.source || "isic");
      return;
    }

    const fallback = fallbackPlatformFor(context);
    if (fallback) applySelectedPlatform(S, index, fallback.platform, fallback.source);
  });
}

async function queryLITStationPlatform(S, index, force = false) {
  const selected = S.selected;
  if (!selected?.stops?.[index] || !selected.live) return;

  const stop = selected.stops[index];
  const station = parentCode(stop);
  const effectiveOrigin = parentCode(selected.stops[0]);
  const effectiveDestination = parentCode(selected.stops[selected.stops.length - 1]);
  const policyContext = {
    line:selected.live.line,
    circulation:selected.circulation,
    ascending:Boolean(selected.live.ascending),
    station,
    effectiveOrigin,
    effectiveDestination,
    isOrigin:index === 0,
    isFinal:index === selected.stops.length - 1
  };
  const fixed = fixedPlatformFor(policyContext);
  const fallback = fallbackPlatformFor(policyContext);

  /* Reglas inequívocas: L12/SR, L7/GR y TB1. */
  if (fixed) {
    rememberPlatform(selected.live.id, station, fixed.platform, "fixed", { circulation:selected.live.circulation });
    applySelectedPlatform(S, index, fixed.platform, "fixed");
    return;
  }

  /* Nunca inventamos vía de recepción en PC(desc) ni NA/PN/RE(asc). */
  if (suppressPlatformFor(policyContext)) {
    clearSelectedPlatform(S, index);
    return;
  }

  /* En un destino final no consultamos una pantalla de salidas para deducir
     una vía de llegada: usamos únicamente la regla/fallback permitido. */
  if (index >= selected.stops.length - 1) {
    if (fallback) applySelectedPlatform(S, index, fallback.platform, fallback.source);
    return;
  }

  const selectionKey = `${selected.live.id}|${selected.circulation}`;

  try {
    const parsed = await fetchIsicStation(S.config.isic, station, { force });
    if (!S.selected || `${S.selected.live?.id}|${S.selected.circulation}` !== selectionKey) return;

    const delayAdjustmentMinutes = estimateDelayAdjustmentMinutes(S, parsed.fetchedAt);
    const context = {
      key:selected.live.id,
      id:selected.live.id,
      circulation:selected.circulation,
      line:selected.live.line,
      onTime:selected.live.onTime,
      ascending:Boolean(selected.live.ascending),
      station,
      effectiveOrigin,
      effectiveDestination,
      isOrigin:index === 0,
      isFinal:index === selected.stops.length - 1,
      platformHint:fallback?.platform ?? null,
      departure:stop.departure_time || stop.arrival_time,
      delayAdjustmentMinutes,
      originHold:index === 0 && String(selected.live.stationed || "") === effectiveOrigin
    };

    const match = matchContextToRows(context, parsed.rows, parsed.fetchedAt);
    if (normalizePlatformValue(match?.platform) !== null && (match.status === "safe" || match.status === "safe-delay")) {
      rememberPlatform(selected.live.id, station, match.platform, "isic", {
        circulation:selected.circulation,
        row:match.row,
        assessment:match.assessment,
        imageFetchedAt:parsed.fetchedAt
      });
      applySelectedPlatform(S, index, match.platform, "isic");
    } else {
      clearPlatform(selected.live.id, station);
      if (fallback) applySelectedPlatform(S, index, fallback.platform, fallback.source);
      else clearSelectedPlatform(S, index);
    }
  } catch (error) {
    console.warn(`SIM+ LIT: iSIC ${station}`, error);
    const cached = cachedPlatform(selected.live.id, station, S.config.isic?.staleMs || 30000);
    if (normalizePlatformValue(cached?.platform) !== null) applySelectedPlatform(S, index, cached.platform, cached.source || "isic");
    else if (fallback) applySelectedPlatform(S, index, fallback.platform, fallback.source);
  }
}

export async function refreshLITPlatforms(S, { force = false } = {}) {
  const selected = S.selected;
  if (!selected?.stops?.length || !selected.live || !S.config?.isic?.enabled) return;
  if (S.activeView !== "lit" && !force) return;
  if (selected.platformRefreshRunning) return;

  const location = locateOperationalTarget(selected.stops, selected.live);
  if (!location) return;

  const anchor = Math.max(0, location.targetIndex);
  const now = Date.now();
  const near = [];
  const far = [];

  for (let offset = 0; offset < LIT_PLATFORM_NEAR_COUNT; offset += 1) {
    const index = anchor + offset;
    if (index < selected.stops.length - 1) near.push(index);
  }
  for (let offset = LIT_PLATFORM_NEAR_COUNT;
       offset < LIT_PLATFORM_NEAR_COUNT + LIT_PLATFORM_FAR_COUNT;
       offset += 1) {
    const index = anchor + offset;
    if (index < selected.stops.length - 1) far.push(index);
  }

  const due = [];
  for (const index of near) {
    const last = selected.platformAttempts.get(index) || 0;
    if (force || now - last >= LIT_PLATFORM_NEAR_MS) due.push(index);
  }
  for (const index of far) {
    const last = selected.platformAttempts.get(index) || 0;
    if (force || now - last >= LIT_PLATFORM_FAR_MS) due.push(index);
  }

  if (!due.length) return;
  selected.platformRefreshRunning = true;

  try {
    /* Seqüencial per no descarregar diverses captures PNG alhora. */
    for (const index of due) {
      if (!S.selected || S.selected !== selected) break;
      selected.platformAttempts.set(index, Date.now());
      await queryLITStationPlatform(S, index, force);
    }
  } finally {
    if (S.selected === selected) selected.platformRefreshRunning = false;
  }
}

export function focusCurrentLIT(S) {
  if (!S.selected?.stops?.length) return;
  updateCurrent(S, true);
}


export function updateCurrent(S, forceScroll = false) {
  if (!S.selected?.stops?.length) return;

  const live = (S.trains || []).find(
    train => train.circulation === S.selected.circulation
  );

  if (live) S.selected.live = live;

  const location = locateOperationalTarget(S.selected.stops, S.selected.live);
  clearOperationalState();
  updateScheduleCountdown(S, Date.now());

  if (!location) {
    clearStationPointers();
    removeMovingPointer();
    updateHeaderDelay(S, null);
    return;
  }

  const item = document.querySelector(`.lit-item[data-i="${location.targetIndex}"]`);
  const delayed = S.selected?.live?.onTime === false;

  updateHeaderDelay(S, location);

  if (item) {
    item.classList.add("current", location.type);
    item.querySelector(".time")?.classList.toggle("delayed-text", delayed);
    item.classList.toggle("delayed-target", delayed);

    if (location.type === "moving") {
      setMovingPointer(location.targetIndex, delayed);
    } else {
      setStationaryPointer(item, delayed);
    }
  }

  maybeAutoScroll(S, location, forceScroll);
}

export function tickLIT(S) {
  renderDelayStatus(S, "#litDelayStatus");
  updateCurrent(S, false);
  refreshLITPlatforms(S);
  renderNextNavigation(S);
}
