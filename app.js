/* Posada reservas — lógica de la app
   Datos en Supabase (tabla "reservas"). Si config.js no está completo,
   funciona en "modo prueba" guardando solo en la memoria del navegador. */

(() => {
  const CFG = window.CONFIG || {};
  const CASAS = CFG.CASAS || [];
  const casaById = Object.fromEntries(CASAS.map(c => [c.id, c]));
  const CODIGOS_PAIS = [
    { codigo: "+598", pais: "Uruguay" },
    { codigo: "+54", pais: "Argentina" },
    { codigo: "+55", pais: "Brasil" },
    { codigo: "+56", pais: "Chile" },
    { codigo: "+595", pais: "Paraguay" },
    { codigo: "+591", pais: "Bolivia" },
    { codigo: "+51", pais: "Perú" },
    { codigo: "+57", pais: "Colombia" },
    { codigo: "+52", pais: "México" },
    { codigo: "+34", pais: "España" },
    { codigo: "+1", pais: "Estados Unidos / Canadá" }
  ];
  const WD = ["D", "L", "M", "M", "J", "V", "S"];
  const CELL = 44;
  const $ = s => document.querySelector(s);

  let sb = null;            // cliente Supabase
  let reservas = [];
  let canal = null;
  const now = new Date();
  // Rango de meses dibujado en el calendario (se extiende solo al scrollear)
  const mesAdd = (y, m, k) => { const t = y * 12 + m + k; return { y: Math.floor(t / 12), m: ((t % 12) + 12) % 12 }; };
  let rango = { ...mesAdd(now.getFullYear(), now.getMonth(), -2), meses: 12 };
  let visKey = "";          // meses visibles la última vez que se actualizó la lista
  let navObjetivo = null;   // destino de un scroll suave en curso (flechas)

  /* ---------- fechas y formato ---------- */
  const pad = n => String(n).padStart(2, "0");
  const iso = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;
  const todayISO = iso(now.getFullYear(), now.getMonth(), now.getDate());
  const dn = s => { const [y, m, d] = s.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); };
  const fromDn = n => { const d = new Date(n * 864e5); return iso(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  const noches = r => dn(r.fin) - dn(r.inicio);
  const utc = s => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
  const fmtCorto = s => utc(s).toLocaleDateString("es-UY", { day: "numeric", month: "short", timeZone: "UTC" }).replace(".", "");
  const fmtLargo = s => utc(s).toLocaleDateString("es-UY", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const money = (v, mon) => (mon === "UYU" ? "$U " : "US$ ") + new Intl.NumberFormat("es-UY", { maximumFractionDigits: 2 }).format(Number(v) || 0);
  const importe = (v, mon) => v == null ? "Sin registrar" : money(v, mon);
  // Fecha y hora en que se pidió una reserva desde la web: "26 nov, 14:05"
  const fmtPedido = ts => new Date(ts).toLocaleString("es-UY", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).replace(".", "");
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const separarTelefono = telefono => {
    const digitos = String(telefono || "").replace(/\D/g, "");
    const pais = [...CODIGOS_PAIS]
      .sort((a, b) => b.codigo.length - a.codigo.length)
      .find(opcion => digitos.startsWith(opcion.codigo.slice(1)));
    return pais
      ? { codigo: pais.codigo, numero: digitos.slice(pais.codigo.length - 1) }
      : { codigo: "+598", numero: String(telefono || "") };
  };
  const telefonoInternacional = (codigo, numero) => {
    const prefijo = String(codigo).replace(/\D/g, "");
    let digitos = String(numero || "").replace(/\D/g, "");
    if (digitos.startsWith(prefijo)) digitos = digitos.slice(prefijo.length);
    digitos = digitos.replace(/^0+/, "");
    return `+${prefijo} ${digitos}`;
  };
  // Dígitos del número sin el código de país (vacío si solo quedó el "+598")
  const digitosNacionales = telefono => String(separarTelefono(telefono).numero || "").replace(/\D/g, "").replace(/^0+/, "");
  const normalizarTelefonoGuardado = telefono => {
    const partes = separarTelefono(telefono);
    return telefonoInternacional(partes.codigo, partes.numero);
  };
  const estadoPago = r => {
    const total = r.total == null ? null : Number(r.total);
    const senia = r.senia == null ? null : Number(r.senia);
    if (total > 0 && senia !== null && senia >= total) return { clase: "pay-paid", etiqueta: "Pago total" };
    if (senia > 0) return { clase: "pay-deposit", etiqueta: "Seña paga" };
    return { clase: "pay-unpaid", etiqueta: "Sin pagos" };
  };
  const saldoPendiente = r => r.total == null ? null : Math.max(0, Number(r.total) - (Number(r.senia) || 0));
  // Fechas bloqueadas (casa no disponible, sin huésped): barra gris, no cuentan en los totales
  const textoBloqueo = r => (r.comentarios || "").split("\n")[0].trim() || "Bloqueado";

  /* ---------- huéspedes que ya reservaron ---------- */
  // Compara sin mayúsculas, tildes ni espacios de más; el teléfono, solo por sus dígitos
  const normTexto = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase().replace(/\s+/g, " ");
  const normTel = t => normalizarTelefonoGuardado(t).replace(/\D/g, "");
  const fmtConAnio = s => utc(s).toLocaleDateString("es-UY", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).replace(".", "");
  // Reservas (no bloqueos) con el mismo nombre, apellido y teléfono, ordenadas por fecha
  function reservasPrevias(nombre, apellido, telefono) {
    const n = normTexto(nombre), a = normTexto(apellido), t = normTel(telefono);
    if (!n || t.length < 6) return [];
    return reservas
      .filter(r => !r.bloqueada && normTexto(r.nombre) === n && normTexto(r.apellido) === a && normTel(r.telefono) === t)
      .sort((x, z) => x.inicio.localeCompare(z.inicio));
  }
  const calcularResumenPeriodo = (inicio, fin, lista) => {
    const desde = dn(inicio), hasta = dn(fin) + 1;
    const resumen = {
      UYU: 0,
      USD: 0,
      nochesPorCasa: Object.fromEntries(CASAS.map(c => [c.id, 0]))
    };
    for (const reserva of lista) {
      if (reserva.bloqueada || reserva.pendiente) continue;
      const nochesTotales = noches(reserva);
      if (nochesTotales <= 0) continue;
      const nochesEnPeriodo = Math.max(0, Math.min(dn(reserva.fin), hasta) - Math.max(dn(reserva.inicio), desde));
      if (!nochesEnPeriodo) continue;
      if (Object.prototype.hasOwnProperty.call(resumen.nochesPorCasa, reserva.casa)) resumen.nochesPorCasa[reserva.casa] += nochesEnPeriodo;
      if (reserva.total != null && Object.prototype.hasOwnProperty.call(resumen, reserva.moneda)) {
        resumen[reserva.moneda] += Number(reserva.total) * nochesEnPeriodo / nochesTotales;
      }
    }
    resumen.UYU = Math.round(resumen.UYU * 100) / 100;
    resumen.USD = Math.round(resumen.USD * 100) / 100;
    return resumen;
  };

  /* ---------- conversión fila de la base <-> objeto de la app ---------- */
  const fromRow = r => ({
    id: r.id, casa: r.casa, inicio: r.inicio, fin: r.fin,
    nombre: r.nombre, apellido: r.apellido || "", telefono: r.telefono,
    email: r.email || "",
    moneda: r.moneda,
    precioNoche: r.precio_noche == null ? null : Number(r.precio_noche),
    total: r.total == null ? null : Number(r.total),
    senia: r.senia == null ? null : Number(r.senia),
    adultos: Number(r.adultos ?? 1),
    ninos: Number(r.ninos ?? 0),
    mascotas: Number(r.mascotas ?? 0),
    bloqueada: !!r.bloqueada,
    // Pedida desde la web y todavía sin aprobar (ver supabase/prereservas.sql en el repo de la web)
    pendiente: r.estado === "pendiente",
    creada: r.creada || null,
    comentarios: r.comentarios || ""
  });
  const toRow = d => ({
    casa: d.casa, inicio: d.inicio, fin: d.fin,
    nombre: d.nombre, apellido: d.apellido || null, telefono: d.telefono,
    moneda: d.moneda, precio_noche: d.precioNoche, total: d.total, senia: d.senia,
    adultos: d.adultos, ninos: d.ninos, mascotas: d.mascotas, bloqueada: !!d.bloqueada, comentarios: d.comentarios || null
  });

  /* ---------- rango y meses visibles ---------- */
  const rangoIni = () => dn(iso(rango.y, rango.m, 1));
  const rangoFin = () => { const e = mesAdd(rango.y, rango.m, rango.meses); return dn(iso(e.y, e.m, 1)) - 1; };
  const mesDeDn = n => { const [y, m] = fromDn(n).split("-").map(Number); return { y, m: m - 1 }; };
  const nombreMes = (y, m, tipo) => utc(iso(y, m, 1)).toLocaleDateString("es-UY", { month: tipo, timeZone: "UTC" }).replace(".", "");
  const etiquetaMeses = (p, q, conAnio) => {
    if (p.y === q.y && p.m === q.m) return nombreMes(p.y, p.m, "long") + (conAnio ? ` ${p.y}` : "");
    if (p.y === q.y || !conAnio) return `${nombreMes(p.y, p.m, "short")} – ${nombreMes(q.y, q.m, "short")}` + (conAnio ? ` ${q.y}` : "");
    return `${nombreMes(p.y, p.m, "short")} ${p.y} – ${nombreMes(q.y, q.m, "short")} ${q.y}`;
  };

  // Primer y último día (dn) que se ven al menos a la mitad en pantalla
  function diasVisibles() {
    const sc = $("#scroller");
    const label = $(".tl-label")?.offsetWidth || 100;
    const ini = rangoIni(), fin = rangoFin();
    const first = Math.max(0, Math.floor((sc.scrollLeft + CELL / 2) / CELL));
    const last = Math.max(first, Math.floor((sc.scrollLeft + sc.clientWidth - label - CELL / 2) / CELL));
    return { a: Math.min(fin, ini + first), b: Math.min(fin, ini + last) };
  }

  // Agrega meses antes y/o después del rango sin que la vista salte
  function agregarMeses(antes, despues) {
    if (!antes && !despues) return;
    const sc = $("#scroller"), left = sc.scrollLeft, iniViejo = rangoIni();
    if (antes) Object.assign(rango, mesAdd(rango.y, rango.m, -antes));
    rango.meses += antes + despues;
    renderTimeline();
    sc.scrollLeft = left + (iniViejo - rangoIni()) * CELL;
  }

  // Deja al menos 2 meses de margen a cada lado del mes indicado
  function asegurarMes(y, m) {
    const t = y * 12 + m, rs = rango.y * 12 + rango.m, re = rs + rango.meses - 1;
    agregarMeses(Math.max(0, rs - (t - 2)), Math.max(0, t + 2 - re));
  }

  function extenderSiHaceFalta() {
    const { a, b } = diasVisibles();
    if (a - rangoIni() < 31) agregarMeses(3, 0);
    else if (rangoFin() - b < 31) agregarMeses(0, 3);
  }

  function irA(n, suave) {
    const { y, m } = mesDeDn(n);
    asegurarMes(y, m);
    const left = Math.max(0, (n - rangoIni()) * CELL);
    navObjetivo = suave ? { n, left } : null;
    clearTimeout(navT);
    if (suave) navT = setTimeout(terminarNav, 1000); // por si el scroll suave no llega justo al destino
    $("#scroller").scrollTo({ left, behavior: suave ? "smooth" : "auto" });
    actualizarVisibles();
  }

  let navT;
  function terminarNav() {
    clearTimeout(navT);
    if (!navObjetivo) return;
    navObjetivo = null;
    extenderSiHaceFalta();
    actualizarVisibles();
  }

  function saltarMes(k) {
    const base = mesDeDn(navObjetivo ? navObjetivo.n : diasVisibles().a);
    const t = mesAdd(base.y, base.m, k);
    irA(dn(iso(t.y, t.m, 1)), true);
  }

  function actualizarVisibles(forzar) {
    const { a, b } = diasVisibles();
    const p = mesDeDn(a), q = mesDeDn(b);
    const key = `${p.y}-${p.m}|${q.y}-${q.m}`;
    if (!forzar && key === visKey) return;
    visKey = key;
    renderMeses(p, q);
  }

  /* ---------- render del calendario ---------- */
  function render() {
    renderTimeline();
    renderPendientes();
    actualizarVisibles(true);
  }

  // Pre-reservas pedidas desde la web que esperan aprobación (de cualquier mes)
  function renderPendientes() {
    const lista = reservas.filter(r => r.pendiente).sort((x, z) => x.inicio.localeCompare(z.inicio));
    $("#pendingBox").hidden = !lista.length;
    $("#pendingTitle").textContent = lista.length === 1 ? "1 reserva pendiente de aprobación" : `${lista.length} reservas pendientes de aprobación`;
    $("#pendingList").innerHTML = lista.map(r => `
      <button class="item" data-id="${esc(r.id)}">
        <span class="stripe pending"></span>
        <span style="min-width:0"><div class="who"><span class="nm">${esc(huespedDe(r))}</span><span class="stay-tag pending-tag">Desde la web</span></div>
          <div class="when num">${esc(casaById[r.casa]?.nombre || "")} · ${fmtCorto(r.inicio)} → ${fmtCorto(r.fin)} · ${r.adultos} ${r.adultos === 1 ? "adulto" : "adultos"} · ${r.ninos} ${r.ninos === 1 ? "niño" : "niños"}${r.mascotas ? ` · ${r.mascotas} ${r.mascotas === 1 ? "mascota" : "mascotas"}` : ""}</div>
          <div class="item-payment pending-text">Tocá para confirmar o rechazar</div></span>
        <span class="amt num">${importe(r.total, r.moneda)}<small>${noches(r)} ${noches(r) === 1 ? "noche" : "noches"}</small></span>
      </button>`).join("");
  }

  function renderTimeline() {
    const mStart = rangoIni(), mEnd = rangoFin(), N = mEnd - mStart + 1;
    const tl = $("#tl");
    tl.style.setProperty("--days", N);
    const dias = [];
    for (let i = 0; i < N; i++) {
      const s = fromDn(mStart + i), wd = utc(s).getUTCDay();
      dias.push({ s, d: Number(s.slice(8)), cls: `${wd === 0 || wd === 6 ? " wk" : ""}${s.endsWith("-01") ? " month-start" : ""}`, wd });
    }

    let html = `<div class="tl-row head"><div class="tl-label">Casa</div><div class="tl-cells">`;
    for (const x of dias) {
      html += `<div class="cell${x.cls}${x.s === todayISO ? " today" : ""}"><span>${WD[x.wd]}</span><b class="num">${x.d}</b></div>`;
    }
    html += `</div></div>`;

    const todayIdx = dn(todayISO) - mStart;
    for (const c of CASAS) {
      html += `<div class="tl-row"><div class="tl-label"><span class="swatch c-${c.id}"></span>${esc(c.nombre)}</div><div class="tl-cells">`;
      for (const x of dias) {
        html += `<button class="cell${x.cls}" data-casa="${c.id}" data-dia="${x.s}" aria-label="Nueva reserva en ${esc(c.nombre)}, ${fmtCorto(x.s)}"></button>`;
      }
      if (todayIdx >= 0 && todayIdx < N) html += `<span class="today-line" style="left:${(todayIdx + 0.5) * CELL - 1}px"></span>`;
      for (const r of reservas.filter(r => r.casa === c.id)) {
        const a = dn(r.inicio), b = dn(r.fin);
        if (a > mEnd || b < mStart) continue;
        const left = a >= mStart ? (a - mStart + 0.5) * CELL + 2 : 0;
        const right = b <= mEnd ? (b - mStart + 0.5) * CELL - 2 : N * CELL;
        if (right - left < 6) continue;
        const corte = `${a < mStart ? " cut-l" : ""}${b > mEnd ? " cut-r" : ""}`;
        if (r.bloqueada) {
          html += `<button class="bar blocked${corte}" data-id="${esc(r.id)}" style="left:${left}px;width:${right - left}px" title="${esc(`Fechas bloqueadas${r.comentarios ? ` · ${r.comentarios}` : ""}`)}">${esc(textoBloqueo(r))}</button>`;
          continue;
        }
        const huesped = [r.nombre, r.apellido].filter(Boolean).join(" ");
        if (r.pendiente) {
          html += `<button class="bar pending${corte}" data-id="${esc(r.id)}" style="left:${left}px;width:${right - left}px" title="${esc(`${huesped} · Pendiente de aprobación (pedido desde la web)`)}">${esc(r.nombre)}</button>`;
          continue;
        }
        const estado = estadoPago(r);
        const cls = `bar ${estado.clase}${corte}`;
        const saldo = saldoPendiente(r);
        html += `<button class="${cls}" data-id="${esc(r.id)}" style="left:${left}px;width:${right - left}px" title="${esc(`${huesped} · ${estado.etiqueta} · ${saldo == null ? "saldo sin calcular" : `falta ${money(saldo, r.moneda)}`}`)}">${esc(r.nombre)}${r.apellido ? ` ${esc(r.apellido.charAt(0))}.` : ""}</button>`;
      }
      html += `</div></div>`;
    }
    tl.innerHTML = html;
  }

  // Título, resumen y lista de los meses visibles (de p a q, inclusive)
  function renderMeses(p, q) {
    const fin = mesAdd(q.y, q.m, 1);
    const mStart = dn(iso(p.y, p.m, 1)), mEnd = dn(iso(fin.y, fin.m, 1)) - 1, N = mEnd - mStart + 1;
    const unMes = p.y === q.y && p.m === q.m;
    $("#monthTitle").textContent = etiquetaMeses(p, q, true);
    $("#summaryTitle").textContent = `Ocupación de ${etiquetaMeses(p, q, false)}`;

    // Resumen: noches ocupadas por casa en los meses visibles
    $("#summary").innerHTML = CASAS.map(c => {
      let n = 0;
      for (const r of reservas.filter(r => r.casa === c.id && !r.bloqueada && !r.pendiente)) {
        const a = Math.max(dn(r.inicio), mStart), b = Math.min(dn(r.fin), mEnd + 1);
        if (b > a) n += b - a;
      }
      return `<div class="sum"><div class="n"><span class="swatch c-${c.id}"></span>${esc(c.nombre)}</div><div class="v num">${n}</div><div class="s">noches · ${Math.round(n / N * 100)}%</div></div>`;
    }).join("");

    // Lista de los meses visibles: solo las que se están hospedando ahora y las próximas
    // (las que ya se retiraron no aparecen; las que salen hoy sí, hasta mañana)
    const hoy = dn(todayISO);
    // Las fechas bloqueadas no se listan: solo se ven en gris en el calendario
    // Las pendientes de aprobación tienen su propia sección arriba
    const delMes = reservas.filter(r => !r.bloqueada && !r.pendiente && dn(r.inicio) <= mEnd && dn(r.fin) > mStart && dn(r.fin) >= hoy)
      .sort((x, z) => x.inicio.localeCompare(z.inicio));
    $("#listTitle").textContent = `Reservas de ${etiquetaMeses(p, q, false)}`;
    $("#list").innerHTML = delMes.length ? delMes.map(r => `
      <button class="item${aviso(r) ? " has-flag" : ""}" data-id="${esc(r.id)}">${aviso(r)}
        <span class="stripe ${estadoPago(r).clase}"></span>
        <span style="min-width:0"><div class="who"><span class="nm">${esc([r.nombre, r.apellido].filter(Boolean).join(" "))}</span>${etiquetaEstadia(r)}</div>
          <div class="when num">${esc(casaById[r.casa]?.nombre || "")} · ${fmtCorto(r.inicio)} → ${fmtCorto(r.fin)} · ${r.adultos} ${r.adultos === 1 ? "adulto" : "adultos"} · ${r.ninos} ${r.ninos === 1 ? "niño" : "niños"}${r.mascotas ? ` · ${r.mascotas} ${r.mascotas === 1 ? "mascota" : "mascotas"}` : ""}</div>
          <div class="item-payment ${estadoPago(r).clase}">${estadoPago(r).etiqueta} · ${saldoPendiente(r) == null ? "saldo sin calcular" : `falta ${money(saldoPendiente(r), r.moneda)}`}</div></span>
        <span class="amt num">${importe(r.total, r.moneda)}<small>${noches(r)} ${noches(r) === 1 ? "noche" : "noches"}</small></span>
      </button>`).join("")
      : `<div class="empty">No hay reservas actuales ni próximas en ${unMes ? "este mes" : "estos meses"}. Tocá el botón <b>+</b> o un día libre del calendario para cargar una.</div>`;
  }

  // Avisos de entrada y salida: ingresa hoy / mañana, se retira hoy / mañana
  // (una estadía de una noche que empieza hoy lleva los dos: "Ingresa hoy" y "Se retira mañana")
  function avisosDelDia(r) {
    const hoy = dn(todayISO), a = dn(r.inicio), b = dn(r.fin), lista = [];
    if (a === hoy) lista.push("Ingresa hoy");
    else if (a === hoy + 1) lista.push("Ingresa mañana");
    if (b === hoy) lista.push("Se retira hoy");
    else if (b === hoy + 1) lista.push("Se retira mañana");
    return lista;
  }
  // Etiqueta junto al nombre para quien ya estaba hospedado y no se retira todavía
  const etiquetaEstadia = r => {
    const hoy = dn(todayISO);
    return dn(r.inicio) < hoy && dn(r.fin) > hoy + 1 ? `<span class="stay-tag">Hospedado</span>` : "";
  };
  // Avisos en la esquina de la tarjeta, con el color de la casa
  function aviso(r) {
    const lista = avisosDelDia(r);
    return lista.length ? `<span class="flags">${lista.map(t => `<span class="flag c-${r.casa}">${t}</span>`).join("")}</span>` : "";
  }

  function scrollToToday(suave) {
    irA(dn(todayISO) - 2, suave);
  }

  /* ---------- hoja inferior ---------- */
  const closeBtn = `<button type="button" class="close" data-close aria-label="Cerrar"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
  function openSheet(html) {
    $("#sheet").innerHTML = `<div class="grab"></div>` + html;
    $("#sheet").hidden = false; $("#overlay").hidden = false;
    document.body.style.overflow = "hidden";
  }
  function closeSheet() {
    $("#sheet").hidden = true; $("#overlay").hidden = true; $("#sheet").innerHTML = "";
    document.body.style.overflow = "";
  }

  function openForm(pre = {}) {
    const r = Object.assign({ casa: CASAS[0]?.id, inicio: "", fin: "", nombre: "", apellido: "", telefono: "", moneda: "UYU", precioNoche: "", total: "", senia: null, adultos: 1, ninos: 0, mascotas: 0, bloqueada: false }, pre);
    const editing = !!pre.id;
    if (r.bloqueada) Object.assign(r, { nombre: "", apellido: "", telefono: "", adultos: 1, ninos: 0, mascotas: 0 });
    const telefonoParts = separarTelefono(r.telefono);
    openSheet(`
      <h3 id="sheetTitle">${editing ? "Editar reserva" : "Nueva reserva"} ${closeBtn}</h3>
      <form id="form" novalidate>
      <div class="fld"><span class="lbl">Casa *</span>
        <div class="casas">${CASAS.map(c => `<label class="casa-opt"><input type="radio" name="casa" id="casa-${c.id}" value="${c.id}" ${r.casa === c.id ? "checked" : ""} required><span><i class="c-${c.id}"></i>${esc(c.nombre)}</span></label>`).join("")}</div>
      </div>
        <div class="two">
          <div class="fld"><label for="inicio">Entrada *</label><input type="date" id="inicio" value="${esc(r.inicio)}" required></div>
          <div class="fld"><label for="fin">Salida *</label><input type="date" id="fin" value="${esc(r.fin)}" required></div>
        </div>
        <div class="nights num" id="nightsInfo"></div>
        <div class="two solo-reserva">
          <div class="fld"><label for="nombre">Nombre *</label><input id="nombre" autocomplete="off" value="${esc(r.nombre)}" required></div>
          <div class="fld"><label for="apellido">Apellido</label><input id="apellido" autocomplete="off" value="${esc(r.apellido)}"></div>
        </div>
        <div class="people solo-reserva">
          <div class="fld"><label for="adultos">Adultos</label><input id="adultos" type="number" inputmode="numeric" min="0" step="1" value="${esc(r.adultos)}" required></div>
          <div class="fld"><label for="ninos">Niños</label><input id="ninos" type="number" inputmode="numeric" min="0" step="1" value="${esc(r.ninos)}" required></div>
          <div class="fld"><label for="mascotas">Mascotas</label><input id="mascotas" type="number" inputmode="numeric" min="0" step="1" value="${esc(r.mascotas)}" required></div>
        </div>
        <div class="phone-fields solo-reserva">
          <div class="fld"><label for="codigoPais">País</label><select id="codigoPais">${CODIGOS_PAIS.map(p => `<option value="${p.codigo}" ${telefonoParts.codigo === p.codigo ? "selected" : ""}>${p.pais} ${p.codigo}</option>`).join("")}</select></div>
          <div class="fld"><label for="telefono">Número *</label><input id="telefono" type="tel" inputmode="tel" placeholder="99 123 456" value="${esc(telefonoParts.numero)}" required></div>
        </div>
        <div class="notice solo-reserva" id="guestInfo" role="status" hidden></div>
        <div class="three solo-reserva">
          <div class="fld"><label for="moneda">Moneda</label><select id="moneda"><option value="USD" ${r.moneda === "USD" ? "selected" : ""}>US$</option><option value="UYU" ${r.moneda === "UYU" ? "selected" : ""}>$U</option></select></div>
          <div class="fld"><label for="precio">Por noche</label><input id="precio" type="number" inputmode="decimal" min="0" step="any" class="num" value="${r.precioNoche == null ? "" : esc(r.precioNoche)}"></div>
          <div class="fld"><label for="total">Total</label><input id="total" type="number" inputmode="decimal" min="0" step="any" class="num" value="${r.total == null ? "" : esc(r.total)}"></div>
        </div>
        <div class="pay-row">
          <div class="fld solo-reserva"><label for="senia">Seña pagada</label><input id="senia" type="number" inputmode="decimal" min="0" step="0.01" class="num" value="${r.senia == null ? "" : esc(r.senia)}"></div>
          <div class="fld solo-reserva"><span class="lbl">Estado</span><div class="payment-summary" id="paymentSummary"><strong id="paymentStatus"></strong></div></div>
          <div class="fld"><span class="lbl">Bloqueo</span><button type="button" class="block-toggle" id="blockBtn" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><span id="blockTxt">Bloquear fechas</span></button></div>
        </div>
        <div class="fld"><label for="comentarios" id="comentariosLbl">Comentarios</label><textarea id="comentarios" rows="3">${esc(r.comentarios)}</textarea></div>
        <div class="err" id="formErr" hidden></div>
        <div class="notice" id="formSwap" hidden></div>
        <div class="actions">
          <button type="button" class="btn" data-close>Cancelar</button>
          <button type="submit" class="btn primary" id="saveBtn">${editing ? "Guardar cambios" : "Guardar reserva"}</button>
        </div>
      </form>`);

    const f = id => document.getElementById(id);
    let importeFuente = editing && r.total != null && (r.precioNoche == null || Number(r.total) !== noches(r) * Number(r.precioNoche))
      ? "total"
      : "precio";
    const actualizarPago = () => {
      const total = f("total").value === "" ? null : Number(f("total").value);
      const senia = f("senia").value === "" ? null : Number(f("senia").value);
      const estado = estadoPago({ total, senia });
      const excedeTotal = senia !== null && total !== null && senia > total;
      f("paymentSummary").className = `payment-summary ${excedeTotal ? "pay-unpaid" : estado.clase}`;
      f("paymentStatus").textContent = excedeTotal ? "La seña supera el total" : estado.etiqueta;
    };
    const recalc = () => {
      const a = f("inicio").value, b = f("fin").value;
      const n = a && b ? dn(b) - dn(a) : 0;
      if (n > 0) {
        if (importeFuente === "total" && f("total").value !== "") {
          f("precio").value = (Number(f("total").value) / n).toFixed(2);
        } else if (importeFuente === "precio" && f("precio").value !== "") {
          f("total").value = (Math.round(n * Number(f("precio").value) * 100) / 100).toFixed(2);
        }
      }
      f("nightsInfo").textContent = n > 0 ? `${n} ${n === 1 ? "noche" : "noches"}` + (Number(f("precio").value) ? ` × ${money(f("precio").value, f("moneda").value)}` : "") : "";
      actualizarPago();
    };
    f("inicio").addEventListener("change", () => {
      if (f("inicio").value && (!f("fin").value || f("fin").value <= f("inicio").value)) f("fin").value = fromDn(dn(f("inicio").value) + 1);
      recalc();
    });
    ["fin", "moneda"].forEach(id => f(id).addEventListener("input", recalc));
    f("precio").addEventListener("input", () => { importeFuente = "precio"; recalc(); });
    f("total").addEventListener("input", () => { importeFuente = "total"; recalc(); });
    f("senia").addEventListener("input", actualizarPago);
    recalc();

    // Reserva nueva: avisar si la persona ya reservó antes (mismo nombre, apellido y teléfono)
    const revisarHuesped = () => {
      const previas = reservasPrevias(f("nombre").value, f("apellido").value, telefonoInternacional(f("codigoPais").value, f("telefono").value));
      f("guestInfo").hidden = !previas.length;
      if (!previas.length) return;
      const quien = esc(huespedDe(previas[previas.length - 1])); // como quedó escrito en su última reserva
      f("guestInfo").innerHTML = `<b>${quien}</b> ya reservó ${previas.length === 1 ? "1 vez" : `${previas.length} veces`}:<ul>${previas.map(p =>
        `<li>${nombreCasa(p.casa)} · ${fmtConAnio(p.inicio)} → ${fmtConAnio(p.fin)} (${noches(p)} ${noches(p) === 1 ? "noche" : "noches"})${p.inicio > todayISO ? " · próxima" : ""}</li>`).join("")}</ul>`;
    };
    if (!editing) ["nombre", "apellido", "telefono", "codigoPais"].forEach(id => f(id).addEventListener("input", revisarHuesped));

    // Bloqueo de fechas: oculta los datos de huésped y pago
    let bloqueada = !!r.bloqueada;
    const textoGuardar = () => bloqueada ? "Guardar bloqueo" : editing ? "Guardar cambios" : "Guardar reserva";

    // Intercambio de casas pendiente de confirmar (id de la otra reserva)
    let intercambioPendiente = null;
    const cancelarIntercambio = () => {
      if (!intercambioPendiente) return;
      intercambioPendiente = null;
      f("formSwap").hidden = true;
      f("saveBtn").textContent = textoGuardar();
    };
    // Si se cambia cualquier dato, hay que volver a confirmar
    ["input", "change"].forEach(ev => f("form").addEventListener(ev, cancelarIntercambio));

    const aplicarBloqueo = () => {
      f("form").classList.toggle("bloqueo", bloqueada);
      f("blockBtn").setAttribute("aria-pressed", String(bloqueada));
      f("blockTxt").textContent = bloqueada ? "Desbloquear" : "Bloquear fechas";
      f("sheetTitle").firstChild.textContent = (bloqueada ? (editing ? "Editar bloqueo" : "Bloquear fechas") : (editing ? "Editar reserva" : "Nueva reserva")) + " ";
      f("comentariosLbl").textContent = bloqueada ? "Motivo (opcional)" : "Comentarios";
      f("saveBtn").textContent = textoGuardar();
    };
    f("blockBtn").addEventListener("click", () => {
      bloqueada = !bloqueada;
      cancelarIntercambio();
      f("formErr").hidden = true;
      aplicarBloqueo();
    });
    aplicarBloqueo();

    f("form").addEventListener("submit", async e => {
      e.preventDefault();
      const data = bloqueada ? {
        // Bloqueo: sin huésped ni importes
        casa: document.querySelector('input[name="casa"]:checked')?.value,
        inicio: f("inicio").value, fin: f("fin").value, bloqueada: true,
        nombre: "Bloqueado", apellido: "", telefono: "", moneda: f("moneda").value,
        precioNoche: null, total: null, senia: null, adultos: 0, ninos: 0, mascotas: 0,
        comentarios: f("comentarios").value.trim()
      } : {
        casa: document.querySelector('input[name="casa"]:checked')?.value,
        inicio: f("inicio").value, fin: f("fin").value, bloqueada: false,
        nombre: f("nombre").value.trim(), apellido: f("apellido").value.trim(),
        telefono: telefonoInternacional(f("codigoPais").value, f("telefono").value), moneda: f("moneda").value,
        precioNoche: f("precio").value === "" ? null : Number(f("precio").value),
        total: f("total").value === "" ? null : Number(f("total").value),
        senia: f("senia").value === "" ? null : Number(f("senia").value),
        adultos: f("adultos").value === "" ? null : Number(f("adultos").value),
        ninos: f("ninos").value === "" ? null : Number(f("ninos").value),
        mascotas: f("mascotas").value === "" ? null : Number(f("mascotas").value),
        comentarios: f("comentarios").value.trim()
      };
      f("formErr").hidden = true;
      const err = validar(data);
      const ocupacion = err ? null : revisarOcupacion(data, pre.id);
      if (err || ocupacion?.error) {
        cancelarIntercambio();
        f("formErr").innerHTML = err || ocupacion.error; f("formErr").hidden = false; return;
      }
      const otra = ocupacion?.intercambio;
      if (otra && intercambioPendiente !== otra.id) {
        // Primera vez: explicar el intercambio y pedir confirmación
        intercambioPendiente = otra.id;
        f("formSwap").innerHTML = `${nombreCasa(data.casa)} está ocupada por <b>${esc(huespedDe(otra))}</b> (${fmtCorto(otra.inicio)} → ${fmtCorto(otra.fin)}). Si confirmás, se intercambian las casas y cada reserva mantiene sus fechas: <b>${esc(huespedDe(data))}</b> (${fmtCorto(data.inicio)} → ${fmtCorto(data.fin)}) pasa a ${nombreCasa(data.casa)} y <b>${esc(huespedDe(otra))}</b> pasa a ${nombreCasa(ocupacion.casaOriginal)}.`;
        f("formSwap").hidden = false;
        f("saveBtn").textContent = "Intercambiar casas";
        return;
      }
      f("saveBtn").disabled = true; f("saveBtn").textContent = "Guardando…";
      try {
        if (otra) await intercambiar(data, pre.id, otra.id, ocupacion.casaOriginal);
        else await guardar(data, pre.id);
        closeSheet();
        const ini = dn(data.inicio), vis = diasVisibles();
        if (ini < vis.a || ini > vis.b) irA(ini - 2, true);
        toast(otra ? "Casas intercambiadas" : bloqueada ? (pre.id ? "Bloqueo guardado" : "Fechas bloqueadas") : pre.id ? "Cambios guardados" : "Reserva guardada");
      } catch (ex) {
        f("formErr").textContent = mensajeError(ex); f("formErr").hidden = false;
        f("saveBtn").disabled = false; f("saveBtn").textContent = intercambioPendiente ? "Intercambiar casas" : textoGuardar();
      }
    });
  }

  function validar(d) {
    if (!d.casa) return "Elegí una casa.";
    if (!d.inicio || !d.fin) return "Completá la fecha de entrada y la de salida.";
    if (dn(d.fin) <= dn(d.inicio)) return "La salida tiene que ser al menos un día después de la entrada.";
    if (d.bloqueada) return null; // un bloqueo no lleva huésped ni importes
    if (!d.nombre) return "Completá el nombre del huésped.";
    if (digitosNacionales(d.telefono).length < 6) return "Completá el teléfono del huésped.";
    if (d.precioNoche !== null && (!Number.isFinite(d.precioNoche) || d.precioNoche <= 0)) return "El precio por noche debe ser mayor que cero.";
    if (d.total !== null && (!Number.isFinite(d.total) || d.total <= 0)) return "El total debe ser mayor que cero.";
    if (d.senia !== null && (!Number.isFinite(d.senia) || d.senia < 0)) return "La seña debe ser un importe válido igual o mayor a cero.";
    if (d.senia !== null && d.total !== null && d.senia > d.total) return "La seña no puede ser mayor que el total de la estadía.";
    if (!Number.isInteger(d.adultos) || d.adultos < 0) return "Ingresá una cantidad válida de adultos.";
    if (!Number.isInteger(d.ninos) || d.ninos < 0) return "Ingresá una cantidad válida de niños.";
    if (!Number.isInteger(d.mascotas) || d.mascotas < 0) return "Ingresá una cantidad válida de mascotas.";
    return null;
  }

  /* ---------- casa ocupada e intercambio ---------- */
  const huespedDe = r => [r.nombre, r.apellido].filter(Boolean).join(" ");
  const nombreCasa = id => esc(casaById[id]?.nombre || id);
  // Reservas de esa casa que se pisan con las fechas dadas (sin contar las de "excluir")
  const choquesEn = (casa, inicio, fin, excluir) =>
    reservas.filter(o => !excluir.includes(o.id) && o.casa === casa && dn(inicio) < dn(o.fin) && dn(fin) > dn(o.inicio));
  // "<b>Juan Pérez</b> durante las noches del 10 nov al 14 nov" (o "un <b>bloqueo</b> durante…")
  const detalleChoque = (o, inicio, fin) => {
    const desdeN = Math.max(dn(inicio), dn(o.inicio)), hastaN = Math.min(dn(fin), dn(o.fin));
    const desde = fmtCorto(fromDn(desdeN)), hasta = fmtCorto(fromDn(hastaN - 1));
    return `${o.bloqueada ? "un <b>bloqueo</b>" : `<b>${esc(huespedDe(o))}</b>`} durante ${hastaN - desdeN === 1 ? "la noche" : "las noches"} del ${desde}${desde === hasta ? "" : ` al ${hasta}`}`;
  };
  const listaChoques = (choques, inicio, fin) => choques.map(o => detalleChoque(o, inicio, fin)).join(", y por ");

  // Revisa si la casa y las fechas están libres.
  // Devuelve null (libre), { error } (ocupada) o { intercambio } (se pueden intercambiar las casas).
  // Intercambio: al pasar una reserva a otra casa ocupada por UNA sola reserva, las dos cambian
  // de casa y cada una mantiene sus fechas, siempre que ninguna choque con una tercera reserva.
  function revisarOcupacion(d, id) {
    const choques = choquesEn(d.casa, d.inicio, d.fin, [id]);
    if (!choques.length) return null;
    const original = id ? reservas.find(o => o.id === id) : null;
    const otra = choques.length === 1 ? choques[0] : null;
    // Los bloqueos no se intercambian: solo reservas con huésped
    if (original && otra && original.casa !== d.casa && !d.bloqueada && !otra.bloqueada) {
      const bloqueos = choquesEn(original.casa, otra.inicio, otra.fin, [id, otra.id]);
      if (bloqueos.length) {
        return { error: `No se pueden intercambiar las casas: para que <b>${esc(huespedDe(otra))}</b> pase a ${nombreCasa(original.casa)} (${fmtCorto(otra.inicio)} → ${fmtCorto(otra.fin)}), esa casa tiene que estar libre, pero está ocupada por ${listaChoques(bloqueos, otra.inicio, otra.fin)}. Elegí otra casa o cambiá las fechas.` };
      }
      return { intercambio: otra, casaOriginal: original.casa };
    }
    return { error: `No se puede ${d.bloqueada ? "bloquear" : id ? "cambiar a" : "reservar en"} ${nombreCasa(d.casa)}: ya está ocupada por ${listaChoques(choques, d.inicio, d.fin)}. Elegí otra casa o cambiá las fechas.` };
  }

  function openDetail(id) {
    const r = reservas.find(x => x.id === id); if (!r) return;
    const estado = estadoPago(r);
    const conNumero = digitosNacionales(r.telefono).length > 0;
    const telefono = conNumero ? normalizarTelefonoGuardado(r.telefono) : "";
    const tel = telefono.replace(/\D/g, "");
    const wa = tel ? "https://wa.me/" + tel : "";
    if (r.bloqueada) openSheet(`
      <h3 id="sheetTitle">Fechas bloqueadas ${closeBtn}</h3>
      <div class="detail">
        <div class="drow"><span>Casa</span><span class="tag"><span class="swatch c-${r.casa}"></span>${esc(casaById[r.casa]?.nombre || "")}</span></div>
        <div class="drow"><span>Desde</span><span class="num">${fmtLargo(r.inicio)}</span></div>
        <div class="drow"><span>Hasta</span><span class="num">${fmtLargo(r.fin)}</span></div>
        <div class="drow"><span>Noches</span><span class="num">${noches(r)}</span></div>
        ${r.comentarios ? `<div class="drow"><span>Motivo</span><span class="comments-text">${esc(r.comentarios).replace(/\n/g, "<br>")}</span></div>` : ""}
        <div class="drow"><span>Estado</span><span class="payment-badge blocked">Bloqueado</span></div>
      </div>
      <div class="err" id="detErr" hidden></div>
      <div class="actions">
        <button type="button" class="btn danger" id="delBtn">Eliminar</button>
        <button type="button" class="btn primary" id="editBtn">Editar</button>
      </div>`);
    else openSheet(`
      <h3 id="sheetTitle">${esc([r.nombre, r.apellido].filter(Boolean).join(" "))}${r.pendiente ? ` <span class="payment-badge pending">Pendiente</span>` : ""} ${closeBtn}</h3>
      <div class="detail">
        <div class="drow"><span>Casa</span><span class="tag"><span class="swatch c-${r.casa}"></span>${esc(casaById[r.casa]?.nombre || "")}</span></div>
        <div class="drow"><span>Entrada</span><span class="num">${fmtLargo(r.inicio)}</span></div>
        <div class="drow"><span>Salida</span><span class="num">${fmtLargo(r.fin)}</span></div>
        <div class="drow"><span>Noches</span><span class="num">${noches(r)}</span></div>
        <div class="drow"><span>Adultos</span><span class="num">${r.adultos}</span></div>
        <div class="drow"><span>Niños</span><span class="num">${r.ninos}</span></div>
        <div class="drow"><span>Mascotas</span><span class="num">${r.mascotas}</span></div>
        ${r.comentarios ? `<div class="drow"><span>Comentarios</span><span class="comments-text">${esc(r.comentarios).replace(/\n/g, "<br>")}</span></div>` : ""}
        <div class="drow"><span>Por noche</span><span class="num">${importe(r.precioNoche, r.moneda)}</span></div>
        <div class="drow"><span>Total</span><span class="num">${importe(r.total, r.moneda)}</span></div>
        <div class="drow"><span>Seña paga</span><span class="num">${importe(r.senia, r.moneda)}</span></div>
        <div class="drow"><span>Falta pagar</span><span class="num">${saldoPendiente(r) == null ? "Sin calcular" : money(saldoPendiente(r), r.moneda)}</span></div>
        ${r.pendiente
          ? `<div class="drow"><span>Estado</span><span class="payment-badge pending">Pendiente de aprobación</span></div>${r.creada ? `<div class="drow"><span>Pedida desde la web</span><span class="num">${fmtPedido(r.creada)}</span></div>` : ""}`
          : `<div class="drow"><span>Estado de pago</span><span class="payment-badge ${estado.clase}">${estado.etiqueta}</span></div>`}
        <div class="drow"><span>Teléfono</span><span class="num">${telefono ? esc(telefono) : "Sin teléfono"}</span></div>
        ${r.email ? `<div class="drow"><span>Email</span><a class="num" href="mailto:${esc(r.email)}">${esc(r.email)}</a></div>` : ""}
      </div>
      <div class="links">
        ${tel ? `<a href="tel:+${esc(tel)}">Llamar</a>` : ""}
        ${wa ? `<a href="${wa}" target="_blank" rel="noopener">WhatsApp</a>` : ""}
      </div>
      <div class="err" id="detErr" hidden></div>
      ${r.pendiente ? `<p class="pending-note">Pedida desde la web: las fechas quedan apartadas hasta que la confirmes o la rechaces. Antes de confirmar, escribile por WhatsApp y revisá casa, precio y seña con <b>Editar</b>.</p>` : ""}
      <div class="actions">
        <button type="button" class="btn danger" id="delBtn">${r.pendiente ? "Rechazar" : "Eliminar"}</button>
        <button type="button" class="btn${r.pendiente ? "" : " primary"}" id="editBtn">Editar</button>
        ${r.pendiente ? `<button type="button" class="btn primary" id="confirmBtn">Confirmar</button>` : ""}
      </div>`);
    $("#editBtn").addEventListener("click", () => openForm(r));
    $("#confirmBtn")?.addEventListener("click", async e => {
      const btn = e.currentTarget;
      btn.disabled = true; btn.textContent = "Confirmando…";
      try { await confirmar(r.id); closeSheet(); toast("Reserva confirmada"); }
      catch (ex) { $("#detErr").textContent = mensajeError(ex); $("#detErr").hidden = false; btn.disabled = false; btn.textContent = "Confirmar"; }
    });
    const del = $("#delBtn");
    del.addEventListener("click", async () => {
      const verbo = r.pendiente ? "Rechazar" : "Eliminar";
      if (!del.classList.contains("armed")) { del.classList.add("armed"); del.textContent = `Tocá de nuevo para ${verbo.toLowerCase()}`; return; }
      del.disabled = true; del.textContent = r.pendiente ? "Rechazando…" : "Eliminando…";
      try { await eliminar(r.id); closeSheet(); toast(r.pendiente ? "Pedido rechazado: las fechas quedaron libres" : r.bloqueada ? "Bloqueo eliminado" : "Reserva eliminada"); }
      catch (ex) { $("#detErr").textContent = mensajeError(ex); $("#detErr").hidden = false; del.disabled = false; del.textContent = verbo; del.classList.remove("armed"); }
    });
  }

  /* ---------- datos ---------- */
  async function cargar() {
    if (!sb) return;
    const { data, error } = await sb.from("reservas").select("*").order("inicio");
    if (error) { setStatus("No se pudieron cargar las reservas: " + error.message, true); return; }
    reservas = data.map(fromRow);
    render();
  }

  async function guardar(data, id) {
    if (!sb) { // modo prueba
      if (id) reservas = reservas.map(r => r.id === id ? { id, ...data } : r);
      else reservas.push({ id: "local-" + Date.now(), ...data });
      render(); return;
    }
    const q = id
      ? sb.from("reservas").update({ ...toRow(data), actualizada: new Date().toISOString() }).eq("id", id)
      : sb.from("reservas").insert(toRow(data));
    const { error } = await q;
    if (error) throw error;
    await cargar();
  }

  // La reserva "id" pasa a la casa de "otroId" con los datos nuevos, y "otroId" pasa a "casaOriginal".
  // En Supabase se hace todo junto con la función intercambiar_casas (ver supabase.sql).
  async function intercambiar(data, id, otroId, casaOriginal) {
    if (!sb) { // modo prueba
      reservas = reservas.map(r => r.id === id ? { id, ...data } : r.id === otroId ? { ...r, casa: casaOriginal } : r);
      render(); return;
    }
    const { error } = await sb.rpc("intercambiar_casas", { p_id: id, p_otro: otroId, p_datos: toRow(data) });
    if (error) throw error;
    await cargar();
  }

  // Aprueba una pre-reserva pedida desde la web: pasa a ser una reserva normal
  async function confirmar(id) {
    if (!sb) { reservas = reservas.map(r => r.id === id ? { ...r, pendiente: false } : r); render(); return; }
    const { error } = await sb.from("reservas").update({ estado: "confirmada", actualizada: new Date().toISOString() }).eq("id", id);
    if (error) throw error;
    await cargar();
  }

  async function eliminar(id) {
    if (!sb) { reservas = reservas.filter(r => r.id !== id); render(); return; }
    const { error } = await sb.from("reservas").delete().eq("id", id);
    if (error) throw error;
    await cargar();
  }

  function mensajeError(ex) {
    const code = ex && ex.code;
    if (code === "23P01") return "No se pudo guardar porque otra reserva ocupa esas fechas en esa casa. Actualizá el calendario y elegí otra casa o cambiá las fechas.";
    if (code === "42501") return "Supabase rechazó el guardado por permisos de la base de datos. Hay que actualizar los permisos ejecutando de nuevo el archivo supabase.sql; no significa que hayas ingresado mal.";
    if (code === "PGRST301") return "La sesión de acceso venció o no es válida. Tocá Salir e ingresá de nuevo.";
    if (code === "23514") return "Algún dato no es válido (fechas, casa o moneda). Revisá el formulario.";
    if (code === "PGRST204") return "Falta actualizar la base de datos (por ejemplo, los campos de mascotas o de bloqueo): ejecutá de nuevo el archivo supabase.sql en Supabase.";
    if (code === "PGRST202") return "Falta actualizar la base de datos para poder intercambiar casas: ejecutá de nuevo el archivo supabase.sql en Supabase.";
    if (code === "PH001") return "No se pudo intercambiar porque la otra reserva cambió mientras tanto. Cerrá, revisá el calendario e intentá de nuevo.";
    return "No se pudo guardar. Revisá tu conexión e intentá de nuevo." + (ex?.message ? ` (${ex.message})` : "");
  }

  function setStatus(text, warn) {
    $("#statusText").textContent = text;
    $("#status").classList.toggle("warn", !!warn);
  }
  let toastT;
  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2200);
  }

  /* ---------- tiempo real: si la otra persona carga algo, se actualiza solo ---------- */
  function escucharCambios() {
    if (!sb || canal) return;
    canal = sb.channel("reservas-cambios")
      .on("postgres_changes", { event: "*", schema: "public", table: "reservas" }, cambio => {
        if (cambio.eventType === "INSERT" && cambio.new?.estado === "pendiente") toast("Nueva reserva desde la web: revisala en Pendientes");
        cargar();
      })
      .subscribe(status => {
        if (status === "SUBSCRIBED") setStatus("Sincronizado · los cambios se ven en ambos celulares");
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") setStatus("Guardado en línea · actualizá la página para ver cambios de la otra persona", true);
      });
    // Al volver a la app (por ej. desde WhatsApp), recargar por si hubo cambios
    // Si cambió el día (la app quedó abierta de un día para otro), recargar para actualizar "hoy"
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      const d = new Date();
      if (iso(d.getFullYear(), d.getMonth(), d.getDate()) !== todayISO) location.reload();
      else cargar();
    });
  }

  /* ---------- eventos ---------- */
  function wire() {
    $("#cleanStart").value = todayISO;
    $("#cleanEnd").value = fromDn(dn(todayISO) + 6);
    $("#calculateClean").addEventListener("click", () => {
      const inicio = $("#cleanStart").value, fin = $("#cleanEnd").value, error = $("#cleanErr");
      error.hidden = true;
      const fallo = !inicio || !fin ? "Elegí las dos fechas."
        : inicio > fin ? "La fecha inicial no puede ser posterior a la fecha final."
        : dn(fin) - dn(inicio) > 61 ? "Elegí un período de hasta 2 meses."
        : null;
      if (fallo) { error.textContent = fallo; error.hidden = false; return; }
      mostrarLimpiezas(inicio, fin, calcularLimpiezas(inicio, fin, reservas));
    });
    $("#reportStart").value = iso(now.getFullYear(), now.getMonth(), 1);
    $("#reportEnd").value = todayISO;
    $("#reportStart").max = todayISO;
    $("#reportEnd").max = todayISO;
    $("#calculateReport").addEventListener("click", () => {
      const inicio = $("#reportStart").value;
      const fin = $("#reportEnd").value;
      const error = $("#reportErr");
      error.hidden = true;
      if (!inicio || !fin) {
        error.textContent = "Elegí las dos fechas del período.";
        error.hidden = false;
        return;
      }
      if (inicio > fin) {
        error.textContent = "La fecha inicial no puede ser posterior a la fecha final.";
        error.hidden = false;
        return;
      }
      if (fin > todayISO) {
        error.textContent = "No se pueden calcular montos de fechas futuras.";
        error.hidden = false;
        return;
      }
      mostrarResumenPeriodo(calcularResumenPeriodo(inicio, fin, reservas));
    });
    $("#overlay").addEventListener("click", closeSheet);
    $("#sheet").addEventListener("click", e => { if (e.target.closest("[data-close]")) closeSheet(); });
    document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("#sheet").hidden) closeSheet(); });
    $("#prev").addEventListener("click", () => saltarMes(-1));
    $("#next").addEventListener("click", () => saltarMes(1));
    $("#todayBtn").addEventListener("click", () => scrollToToday(true));
    const sc = $("#scroller");
    let rafPendiente = false;
    sc.addEventListener("scroll", () => {
      if (rafPendiente) return;
      rafPendiente = true;
      requestAnimationFrame(() => {
        rafPendiente = false;
        if (navObjetivo && Math.abs(sc.scrollLeft - navObjetivo.left) < 2) navObjetivo = null;
        if (!navObjetivo) extenderSiHaceFalta();
        actualizarVisibles();
      });
    }, { passive: true });
    // Si la persona toca o usa la rueda durante un salto de mes, manda su scroll
    ["pointerdown", "wheel", "touchstart"].forEach(ev => sc.addEventListener(ev, () => { navObjetivo = null; clearTimeout(navT); }, { passive: true }));
    sc.addEventListener("scrollend", terminarNav);
    window.addEventListener("resize", () => actualizarVisibles());
    $("#fab").addEventListener("click", () => openForm({ inicio: todayISO, fin: fromDn(dn(todayISO) + 1) }));
    $("#tl").addEventListener("click", e => {
      const bar = e.target.closest(".bar"); if (bar) return openDetail(bar.dataset.id);
      const cell = e.target.closest("button.cell");
      if (cell) openForm({ casa: cell.dataset.casa, inicio: cell.dataset.dia, fin: fromDn(dn(cell.dataset.dia) + 1) });
    });
    $("#list").addEventListener("click", e => { const it = e.target.closest(".item"); if (it) openDetail(it.dataset.id); });
    $("#pendingList").addEventListener("click", e => { const it = e.target.closest(".item"); if (it) openDetail(it.dataset.id); });
    $("#logout").addEventListener("click", async () => { await sb.auth.signOut(); location.reload(); });
    $("#togglePassword").addEventListener("click", e => {
      const button = e.currentTarget;
      const visible = button.getAttribute("aria-pressed") !== "true";
      $("#loginPass").type = visible ? "text" : "password";
      button.setAttribute("aria-pressed", String(visible));
      button.setAttribute("aria-label", visible ? "Ocultar contraseña" : "Mostrar contraseña");
      button.title = visible ? "Ocultar contraseña" : "Mostrar contraseña";
    });
    $("#loginForm").addEventListener("submit", async e => {
      e.preventDefault();
      const btn = $("#loginBtn"), err = $("#loginErr");
      err.hidden = true; btn.disabled = true; btn.textContent = "Ingresando…";
      const usuario = $("#loginUser").value.trim().toLowerCase();
      const pass = $("#loginPass").value;
      if (!usuario || !pass) {
        err.textContent = "Completá el usuario y la contraseña.";
        err.hidden = false; btn.disabled = false; btn.textContent = "Ingresar"; return;
      }
      const email = usuario.includes("@") ? usuario : `${usuario}@${CFG.LOGIN_DOMINIO || "example.com"}`;
      const { error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) {
        err.textContent = "El usuario o la contraseña no coinciden. Revisalos e intentá de nuevo.";
        err.hidden = false; btn.disabled = false; btn.textContent = "Ingresar"; return;
      }
      location.reload();
    });
  }

  /* ---------- limpiezas: salidas e ingresos por día ---------- */
  const SALIDA_HORA = "12 h", INGRESO_HORA = "15 h";
  const fmtDia = s => { const t = utc(s).toLocaleDateString("es-UY", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }); return t.charAt(0).toUpperCase() + t.slice(1); };
  const fmtDiaCorto = s => utc(s).toLocaleDateString("es-UY", { weekday: "long", day: "numeric", timeZone: "UTC" });
  const enDias = n => n === 1 ? "mañana" : `en ${n} días`;

  // Para cada día del período: qué casa se desocupa, cuál recibe gente y cuáles siguen ocupadas.
  // Solo reservas confirmadas (sin bloqueos ni pendientes).
  function calcularLimpiezas(inicio, fin, lista) {
    const confirmadas = lista.filter(r => !r.bloqueada && !r.pendiente);
    const dias = [];
    for (let d = dn(inicio); d <= dn(fin); d++) {
      const dia = fromDn(d), casas = [], ocupadas = [];
      for (const c of CASAS) {
        const deCasa = confirmadas.filter(r => r.casa === c.id);
        const sale = deCasa.some(r => r.fin === dia);
        const entra = deCasa.some(r => r.inicio === dia);
        if (sale || entra) {
          let proximo = null;
          if (sale && !entra) {
            const sig = deCasa.filter(r => r.inicio > dia).sort((x, z) => x.inicio.localeCompare(z.inicio))[0];
            if (sig) proximo = { fecha: sig.inicio, dias: dn(sig.inicio) - d };
          }
          casas.push({ casa: c, sale, entra, proximo });
        } else if (deCasa.some(r => r.inicio < dia && r.fin > dia)) ocupadas.push(c);
      }
      if (casas.length) dias.push({ dia, casas, ocupadas });
    }
    return dias;
  }

  function mostrarLimpiezas(inicio, fin, dias) {
    const rango = inicio === fin ? fmtDia(inicio) : `${fmtDia(inicio)} al ${fmtDia(fin).toLowerCase()}`;
    const fila = ({ casa, sale, entra, proximo }) => {
      let detalle, aviso, clase;
      if (sale && entra) { detalle = `Se retiran a las ${SALIDA_HORA} y entra gente nueva a las ${INGRESO_HORA}`; aviso = "Limpiar hoy"; clase = "urgente"; }
      else if (sale && proximo && proximo.dias <= 1) { detalle = `Se retiran a las ${SALIDA_HORA}. Entra gente ${enDias(proximo.dias)} (${fmtDiaCorto(proximo.fecha)})`; aviso = "Limpiar hoy"; clase = "urgente"; }
      else if (sale && proximo) { detalle = `Se retiran a las ${SALIDA_HORA}. Entra gente ${enDias(proximo.dias)} (${fmtDiaCorto(proximo.fecha)})`; aviso = "Puede esperar"; clase = "espera"; }
      else if (sale) { detalle = `Se retiran a las ${SALIDA_HORA}. Todavía no hay próximo ingreso`; aviso = "Puede esperar"; clase = "espera"; }
      else { detalle = `Entra gente a las ${INGRESO_HORA}`; aviso = "Tiene que estar lista"; clase = "lista"; }
      return `<li class="clean-row"><span class="swatch c-${casa.id}"></span><div><strong>${esc(casa.nombre)}</strong><span>${detalle}</span></div><em class="clean-tag ${clase}">${aviso}</em></li>`;
    };
    // Se muestra en una hoja a pantalla completa, para sacarle una captura sin botones encima
    openSheet(`
      <h3 id="sheetTitle">Limpiezas ${closeBtn}</h3>
      <div class="clean-card" id="cleanCard">
        <div class="clean-head"><strong>Limpiezas · Posada Horizonte</strong><span>${rango}</span></div>
        ${dias.length ? dias.map(d => `
          <div class="clean-day">
            <h4>${fmtDia(d.dia)}</h4>
            <ul>${d.casas.map(fila).join("")}</ul>
            ${d.ocupadas.length ? `<p class="clean-busy">Siguen ocupadas: ${d.ocupadas.map(c => esc(c.nombre)).join(", ")}</p>` : ""}
          </div>`).join("") : `<p class="clean-empty">No hay salidas ni ingresos en estas fechas.</p>`}
      </div>
      <button type="button" class="btn wa-share" id="shareClean">${ICONO_WA} Enviar por WhatsApp</button>`);
    $("#shareClean").addEventListener("click", e => compartirLimpiezas(e.currentTarget, inicio, fin, rango));
  }

  /* Enviar el reporte como imagen JPG: se dibuja la tarjeta tal como se ve y se abre el menú
     "Compartir" del celular (ahí se elige WhatsApp). Si el navegador no puede compartir archivos,
     se descarga la imagen para adjuntarla a mano. */
  const ICONO_WA = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>`;
  let html2canvasListo = null;
  const cargarHtml2canvas = () => html2canvasListo ||= new Promise((ok, mal) => {
    if (window.html2canvas) return ok(window.html2canvas);
    const s = document.createElement("script");
    s.src = "vendor/html2canvas.min.js"; // html2canvas 1.4.1 (licencia MIT)
    s.onload = () => ok(window.html2canvas);
    s.onerror = () => { html2canvasListo = null; mal(new Error("No se pudo cargar html2canvas")); };
    document.head.appendChild(s);
  });

  async function compartirLimpiezas(boton, inicio, fin, rango) {
    const tarjeta = $("#cleanCard");
    const textoBoton = boton.innerHTML;
    boton.disabled = true; boton.textContent = "Preparando imagen…";
    try {
      const html2canvas = await cargarHtml2canvas();
      const fondo = getComputedStyle($("#sheet")).backgroundColor;
      const lienzo = await html2canvas(tarjeta, { backgroundColor: fondo, scale: Math.max(2, window.devicePixelRatio || 1), useCORS: true, logging: false });
      const blob = await new Promise(ok => lienzo.toBlob(ok, "image/jpeg", 0.92));
      if (!blob) throw new Error("No se pudo crear la imagen");
      const nombre = inicio === fin ? `limpiezas-${inicio}.jpg` : `limpiezas-${inicio}-al-${fin}.jpg`;
      const archivo = new File([blob], nombre, { type: "image/jpeg" });
      if (navigator.canShare && navigator.canShare({ files: [archivo] })) {
        try { await navigator.share({ files: [archivo], title: `Limpiezas · ${rango}` }); }
        catch (e) { if (e.name !== "AbortError") throw e; }
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob); a.download = nombre;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        toast("Se descargó la imagen: adjuntala en WhatsApp");
      }
    } catch (e) {
      console.warn("[limpiezas]", e);
      toast("No se pudo preparar la imagen. Probá de nuevo o sacale una captura.");
    } finally {
      boton.disabled = false; boton.innerHTML = textoBoton;
    }
  }

  function mostrarResumenPeriodo(resumen) {
    $("#reportResults").innerHTML = `
      <div class="report-totals">
        <div class="report-total"><span>Total en pesos uruguayos</span><strong>${money(resumen.UYU, "UYU")}</strong></div>
        <div class="report-total"><span>Total en dólares</span><strong>${money(resumen.USD, "USD")}</strong></div>
      </div>
      <h3>Noches alquiladas por casa</h3>
      <div class="report-houses">${CASAS.map(c => `
        <div class="report-house"><span class="swatch c-${c.id}"></span><span>${esc(c.nombre)}</span><strong>${resumen.nochesPorCasa[c.id]} ${resumen.nochesPorCasa[c.id] === 1 ? "noche" : "noches"}</strong></div>
      `).join("")}</div>`;
  }

  function mostrarApp() {
    $("#login").hidden = true; $("#app").hidden = false;
    render(); scrollToToday();
  }

  /* ---------- inicio ---------- */
  async function init() {
    wire();
    const configurado = window.supabase && CFG.SUPABASE_URL && !CFG.SUPABASE_URL.startsWith("PEGAR") && CFG.SUPABASE_KEY && !CFG.SUPABASE_KEY.startsWith("PEGAR");
    if (!configurado) {
      mostrarApp();
      setStatus("Modo prueba: falta completar config.js. Las reservas se pierden al recargar.", true);
      return;
    }
    sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_KEY);

    if (CFG.REQUIERE_LOGIN) {
      const { data } = await sb.auth.getSession();
      if (!data.session) { $("#login").hidden = false; $("#app").hidden = true; return; }
      $("#foot").hidden = false;
      const u = (data.session.user.email || "").split("@")[0];
      $("#whoami").textContent = "Conectada como " + (u.charAt(0).toUpperCase() + u.slice(1));
    }
    mostrarApp();
    await cargar();
    escucharCambios();
  }

  init();
})();
