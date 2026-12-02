/* DeepCatch Market — tienda web conectada a Supabase
   - Catálogo e inventario: tabla dc_productos (un ejemplar vendido deja de estar disponible).
   - Cuentas: Supabase Auth. Carrito, perfil y pedidos se guardan por usuario (RLS).
   - Compra: función dc_crear_pedido (valida y calcula el total en el servidor).
   Sin sesión, el carrito vive en este navegador y se une a tu cuenta al entrar. */
(function () {
  'use strict';

  const ENVIO = 1800;
  const RESERVA_MIN = 20;
  const CATS = { pez: 'Pez profundo', crustaceo: 'Crustáceos', molusco: 'Moluscos' };

  const sb = window.supabase.createClient(window.DC_CONFIG.url, window.DC_CONFIG.key, { auth: { persistSession: true, autoRefreshToken: true } });

  /* ===================== Utilidades ===================== */
  const money = (n) => '$' + new Intl.NumberFormat('en-US').format(n);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const digits = (s) => String(s).replace(/\D/g, '');

  const mem = {};
  const db = {
    get(k, def) { try { const v = localStorage.getItem('dc.' + k); return v == null ? (k in mem ? mem[k] : def) : JSON.parse(v); } catch (e) { return k in mem ? mem[k] : def; } },
    set(k, v) { mem[k] = v; try { localStorage.setItem('dc.' + k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ } },
    del(k) { delete mem[k]; try { localStorage.removeItem('dc.' + k); } catch (e) { /* */ } },
  };

  /* ===================== Datos (Supabase) ===================== */
  let PRODUCTOS = [];
  let user = null;
  let perfilCache = null;
  let cartLines = []; // [{ id, qty }]

  const fromRow = (r) => ({
    id: r.id, nombre: r.nombre, cat: r.categoria, catNombre: CATS[r.categoria] || r.categoria, cientifico: r.cientifico,
    lugar: r.lugar, lote: r.lote, precio: r.precio, coop: r.cooperativa, captura: r.captura, acl: r.aclimatacion,
    cuidados: r.cuidados, tags: r.tags || [], img: r.img, stock: r.stock, disponible: r.stock > 0,
  });
  const byId = (id) => PRODUCTOS.find((p) => p.id === id);
  const byLote = (l) => PRODUCTOS.find((p) => p.lote === String(l || '').trim().toUpperCase());

  async function loadProductos() {
    const { data, error } = await sb.from('dc_productos').select('*').order('orden');
    if (error) throw error;
    PRODUCTOS = data.map(fromRow);
  }

  async function loadCart() {
    let local = db.get('cart', []);
    local = Array.isArray(local) ? local.map((x) => (typeof x === 'string' ? { id: x, qty: 1 } : x)).filter((x) => x && x.id) : [];
    if (user) {
      const rows = local.filter((l) => byId(l.id) && byId(l.id).stock > 0)
        .map((l) => ({ user_id: user.id, producto_id: l.id, cantidad: Math.max(1, Math.min(l.qty || 1, byId(l.id).stock, 99)) }));
      if (rows.length) await sb.from('dc_carrito').upsert(rows, { onConflict: 'user_id,producto_id', ignoreDuplicates: true });
      db.del('cart');
      const { data } = await sb.from('dc_carrito').select('producto_id,cantidad').order('agregado_en');
      cartLines = (data || []).map((r) => ({ id: r.producto_id, qty: r.cantidad }));
    } else {
      cartLines = local;
    }
    if (cartLines.length && !db.get('reserva', 0)) cart.touch();
  }

  let cartQueue = Promise.resolve();
  function queueWrite(fn) {
    cartQueue = cartQueue.then(fn).then((r) => { if (r && r.error) throw r.error; }).catch(async (e) => {
      console.error(e);
      toast('No pudimos guardar tu carrito. Reintentando…', 'warn');
      try { await loadCart(); } catch (x) { /* sin conexión */ }
      badge(); if (['carrito', 'producto', 'catalogo'].includes(current)) render();
    });
  }

  const cart = {
    lines() {
      return cartLines.filter((l) => { const p = byId(l.id); return p && p.stock > 0; })
        .map((l) => ({ id: l.id, qty: Math.max(1, Math.min(l.qty, byId(l.id).stock, 99)) }));
    },
    ids() { return this.lines().map((l) => l.id); },
    items() { return this.lines().map((l) => ({ ...byId(l.id), qty: l.qty })); },
    has(id) { return this.ids().includes(id); },
    qty(id) { const l = this.lines().find((x) => x.id === id); return l ? l.qty : 0; },
    units() { return this.lines().reduce((s2, l) => s2 + l.qty, 0); },
    async set(id, qty) {
      const p = byId(id);
      if (!p || p.stock < 1) return false;
      qty = Math.max(1, Math.min(Math.floor(qty) || 1, p.stock, 99));
      const prev = cartLines;
      cartLines = cartLines.some((l) => l.id === id) ? cartLines.map((l) => (l.id === id ? { id, qty } : l)) : [...cartLines, { id, qty }];
      this.touch(); badge();
      if (user) queueWrite(() => sb.from('dc_carrito').upsert({ user_id: user.id, producto_id: id, cantidad: qty }, { onConflict: 'user_id,producto_id' }));
      else db.set('cart', cartLines);
      return true;
    },
    async add(id, n = 1) { return this.set(id, this.qty(id) + n); },
    async remove(id) {
      cartLines = cartLines.filter((l) => l.id !== id); this.touch(); badge();
      if (user) queueWrite(() => sb.from('dc_carrito').delete().eq('producto_id', id)); else db.set('cart', cartLines);
    },
    async clear() {
      cartLines = []; db.del('reserva'); badge();
      if (user) queueWrite(() => sb.from('dc_carrito').delete().neq('producto_id', '')); else db.del('cart');
    },
    touch() { if (this.ids().length) db.set('reserva', Date.now() + RESERVA_MIN * 60000); else db.del('reserva'); },
    subtotal() { return this.items().reduce((s2, p2) => s2 + p2.precio * p2.qty, 0); },
    envio() { return this.ids().length ? ENVIO : 0; },
    total() { return this.subtotal() + this.envio(); },
    left() { const r = db.get('reserva', 0); return this.ids().length ? Math.max(0, r - Date.now()) : 0; },
  };

  /* ===================== Interfaz general ===================== */
  function badge() {
    const n = cart.units(), el = $('#cartCount');
    if (!el) return;
    el.textContent = n; el.hidden = n === 0;
    $('[data-route="carrito"]').setAttribute('aria-label', n ? `Mi carrito, ${n} ${n === 1 ? 'ejemplar' : 'ejemplares'}` : 'Mi carrito');
  }

  function renderNav() {
    const box = $('#navUser'); if (!box) return;
    box.innerHTML = user
      ? '<a class="nav-link dc-link" data-route="pedidos" href="#/pedidos">Mis pedidos</a><a class="nav-link dc-link" data-route="cuenta" href="#/cuenta">Mi cuenta</a>'
      : '<a class="nav-link dc-link" data-route="cuenta" href="#/cuenta">Entrar</a>';
  }

  function toast(msg, type = 'ok', link) {
    const box = $('#toasts'); if (!box) return;
    const t = document.createElement('div');
    t.className = 'dc-toast ' + type;
    t.innerHTML = `<span>${esc(msg)}</span>${link ? `<a href="${link.href}">${esc(link.text)}</a>` : ''}`;
    box.appendChild(t);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => t.remove(), 4200);
  }

  const mmss = (ms) => { const s = Math.ceil(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };

  function tick() {
    if (cart.ids().length && cart.left() <= 0) {
      cart.clear();
      toast('Tu reserva expiró y los ejemplares volvieron al catálogo.', 'warn');
      if (['carrito', 'pago'].includes(current)) render();
      return;
    }
    $$('[data-timer]').forEach((el) => { el.textContent = mmss(cart.left()); });
  }

  const errMsg = (e) => {
    const m = (e && (e.message || e.error_description)) || '';
    if (/Invalid login credentials/i.test(m)) return 'Correo o contraseña incorrectos.';
    if (/already registered|already been registered/i.test(m)) return 'Ya existe una cuenta con ese correo. Prueba iniciar sesión.';
    if (/not confirmed/i.test(m)) return 'Confirma tu correo antes de entrar (revisa tu bandeja de entrada).';
    if (/rate limit|too many/i.test(m)) return 'Demasiados intentos. Espera un momento e inténtalo de nuevo.';
    if (/Failed to fetch|NetworkError|network/i.test(m)) return 'Sin conexión con el servidor. Revisa tu internet.';
    if (/stock/i.test(m)) return m.replace('No hay suficiente stock de:', 'No hay suficiente stock de:');
    return m || 'Ocurrió un error. Inténtalo de nuevo.';
  };

  /* ===================== Plantillas ===================== */
  const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="#39FF88" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const wrap = (html) => `<div class="dc-view"><div class="container-xxl dc-container">${html}</div></div>`;

  function heroTpl(o) {
    return `
      <section class="dc-page">
        <div class="dc-hero">
          <div>
            <span class="dc-pill">${o.pill}</span>
            <h1>${o.l1}<br>${o.l2}</h1>
            <p>${o.texto}</p>
            <div class="dc-hero-actions">${o.btns}</div>
          </div>
          <div class="dc-hero-art"><img src="img/pez-hero.png" alt="Rape negro, pez abisal con su señuelo luminoso" width="1100" height="561"></div>
        </div>
        ${o.stats}
      </section>`;
  }
  const stats = (items) => `<div class="row dc-stats">${items.map((s) => `
    <div class="col-12 col-sm-6 col-xl-3"><div class="dc-stat"><div class="k">${s.k}</div><div class="v">${s.v}</div><div class="d">${s.d}</div></div></div>`).join('')}</div>`;

  function cardTpl(p) {
    const inCart = cart.has(p.id);
    const add = !p.disponible
      ? ''
      : `<button type="button" class="btn dc-btn dc-btn-add ${inCart ? 'dc-btn-in' : 'dc-btn-quiet'}" data-add="${p.id}" title="${inCart ? 'Ya está en el carrito' : 'Agregar al carrito'}" aria-label="${inCart ? esc(p.nombre) + ' ya está en el carrito' : 'Agregar ' + esc(p.nombre) + ' al carrito'}">${inCart ? '✓' : '+'}</button>`;
    const stk = p.stock > 0 ? `<span class="${p.stock <= 5 ? 'dc-low' : ''}">${p.stock <= 5 ? 'QUEDAN ' + p.stock : 'STOCK ' + p.stock}</span>` : '';
    return `
      <div class="col-12 col-sm-6 col-lg-4 col-xl-3">
        <article class="dc-card ${p.disponible ? '' : 'dc-card-sold'}">
          ${p.disponible ? '' : '<span class="dc-sold">AGOTADO</span>'}
          <img class="ph" src="${p.img}" alt="${esc(p.nombre)}" decoding="async" width="1000" height="563">
          <h3><a href="#/producto/${p.id}">${esc(p.nombre)}</a></h3>
          <div class="lote dc-mono">LOTE ${p.lote} · ${stk || 'SIN STOCK'}</div>
          <div class="foot">
            <span class="price">${money(p.precio)}</span>
            <span class="acts"><a class="btn dc-btn" href="#/producto/${p.id}" aria-label="Ver ${esc(p.nombre)}">Ver</a>${add}</span>
          </div>
        </article>
      </div>`;
  }

  const state = { filtro: 'todo' };
  const gridTpl = () => PRODUCTOS.filter((p) => state.filtro === 'todo' || p.cat === state.filtro).map(cardTpl).join('');

  function orderItems(items) {
    return items.map((p) => {
      const q = p.qty || 1;
      return `
      <div class="it"><img src="${p.img}" alt="${esc(p.nombre)}"><div class="nm"><b>${esc(p.nombre)}</b><span>${q} ${q === 1 ? 'ejemplar' : 'ejemplares'} × ${money(p.precio)} · ${p.lote}</span></div><span class="pr">${money(p.precio * q)}</span></div>`;
    }).join('');
  }
  const totals = (sub, envio, total) => `
      <div class="dc-row"><span>Subtotal</span><b>${money(sub)}</b></div>
      <div class="dc-row"><span>Transporte especializado</span><b>${money(envio)}</b></div>
      <div class="dc-total"><span>Total</span><span class="n">${money(total)}</span></div>`;

  const emptyBox = (titulo, texto, btn = '<a class="btn dc-btn dc-btn-lg" href="#/catalogo">Ver catálogo</a>') => `
      <div class="dc-panel dc-empty">
        <img src="img/logo-256.png" alt="" width="96" height="96">
        <h2>${titulo}</h2><p>${texto}</p>${btn}
      </div>`;

  const normPedido = (o) => ({
    id: o.id, fecha: new Date(o.fecha).toLocaleString('es-MX', { dateStyle: 'long', timeStyle: 'short' }),
    items: (o.dc_pedido_items || []).map((i) => ({ id: i.producto_id, nombre: i.nombre, lote: i.lote, precio: i.precio, img: i.img, qty: i.cantidad || 1 })),
    subtotal: o.subtotal, envio: o.envio, total: o.total, metodo: o.metodo, cliente: o.cliente || {},
  });

  /* ===================== Vistas ===================== */
  const views = {
    inicio() {
      const libres = PRODUCTOS.filter((p) => p.disponible).length;
      return wrap(heroTpl({
        pill: 'PESCA PROFUNDA · ORIGEN VERIFICADO',
        l1: 'Pescado de profundidad', l2: 'de cooperativas.',
        texto: 'Especies extraordinarias, seleccionadas en origen y entregadas con trazabilidad completa hasta tu casa.',
        btns: '<a class="btn dc-btn dc-btn-lg" href="#/catalogo">Explorar catálogo</a><a class="dc-btn-ghost" href="#/como-funciona">Cómo funciona</a>',
        stats: stats([
          { k: 'Origen', v: '100%', d: 'captura trazable' },
          { k: 'Entrega', v: '24–48 h', d: 'cadena fría certificada' },
          { k: 'Comunidad', v: '42', d: 'cooperativas aliadas' },
          { k: 'Temporada', v: String(libres), d: 'especies disponibles hoy' },
        ]),
      }));
    },

    'como-funciona'() {
      return wrap(heroTpl({
        pill: 'CÓMO FUNCIONA · 4 PASOS',
        l1: 'De la captura', l2: 'a tu casa.',
        texto: 'Cuatro pasos entre la captura y tu puerta: vivos, rastreados y con cadena de frío certificada.',
        btns: '<a class="btn dc-btn dc-btn-lg" href="#/catalogo">Explorar catálogo</a><a class="dc-btn-ghost" href="#/trazabilidad">Ver trazabilidad</a>',
        stats: stats([
          { k: 'Paso 1', v: 'Captura', d: 'pesca selectiva en origen' },
          { k: 'Paso 2', v: 'Cadena fría', d: '18 °C verificados' },
          { k: 'Paso 3', v: 'Traslado', d: 'vivo y monitoreado' },
          { k: 'Paso 4', v: 'Entrega', d: 'en 24 a 48 horas' },
        ]),
      }));
    },

    trazabilidad(arg) {
      const q = decodeURIComponent(arg || '');
      const p = q ? byLote(q) : null;
      let res = '';
      if (q && !p) res = `<div class="dc-form-err" role="alert">No encontramos el lote «${esc(q)}». Revisa el código en la ficha de tu ejemplar (por ejemplo MX-BCS-042).</div>`;
      if (p) res = `
        <div class="row g-4 align-items-center">
          <div class="col-md-4"><img class="w-100 rounded-4" src="${p.img}" alt="${esc(p.nombre)}"></div>
          <div class="col-md-8">
            <div class="dc-eyebrow">Lote ${p.lote}</div>
            <h3 class="mt-2 mb-1" style="font-size:26px;font-weight:700">${esc(p.nombre)}</h3>
            <div class="text-secondary">${esc(p.cientifico)} · ${esc(p.lugar)}</div>
            <a class="btn dc-btn mt-3" href="#/producto/${p.id}">Ver ejemplar</a>
          </div>
        </div>
        <ol class="dc-chain">
          <li><b>Captura · ${esc(p.captura)}</b>Pesca selectiva en ${esc(p.lugar)}.</li>
          <li><b>Cooperativa ${esc(p.coop)}</b>Registro de origen y auditoría de terceros 2026.</li>
          <li><b>Aclimatación</b>${esc(p.acl)}.</li>
          <li><b>Cadena fría y entrega</b>Traslado vivo y monitoreado, entrega en 24 a 48 horas.</li>
        </ol>`;
      return wrap(`
        <section class="dc-catalog-head">
          <span class="dc-eyebrow">Trazabilidad · verificada</span>
          <h1 class="dc-title mt-2">Cada captura con nombre propio.</h1>
          <p class="dc-sub">Consulta el lote de tu pedido y conoce su origen, cooperativa y recorrido completo.</p>
          <div class="dc-panel dc-lookup">
            <h2>Consultar un lote</h2>
            <p>El código aparece en la ficha de cada ejemplar y en tu confirmación.</p>
            <form id="loteForm" novalidate>
              <input id="lote" name="lote" list="lotes" value="${esc(q)}" placeholder="MX-BCS-042" autocomplete="off" aria-label="Código de lote" required>
              <datalist id="lotes">${PRODUCTOS.map((x) => `<option value="${x.lote}">${esc(x.nombre)}</option>`).join('')}</datalist>
              <button class="btn dc-btn dc-btn-lg" type="submit">Consultar</button>
            </form>
            <div class="res" aria-live="polite">${res}</div>
          </div>
          ${stats([
            { k: 'Origen', v: '100%', d: 'captura trazable' },
            { k: 'Lotes', v: String(PRODUCTOS.length), d: 'registrados' },
            { k: 'Cooperativas', v: '42', d: 'aliadas en la red' },
            { k: 'Auditoría', v: '2026', d: 'verificada por terceros' },
          ])}
        </section>`);
    },

    catalogo() {
      const n = (c) => PRODUCTOS.filter((p) => p.cat === c).length;
      const chips = [['todo', 'Todo · ' + PRODUCTOS.length], ['pez', 'Pez profundo · ' + n('pez')], ['crustaceo', 'Crustáceos · ' + n('crustaceo')], ['molusco', 'Moluscos · ' + n('molusco')]];
      return wrap(`
        <section class="dc-catalog-head">
          <h1 class="dc-title">Capturas disponibles</h1>
          <p class="dc-sub">Ejemplares vivos · inventario actualizado en tiempo real</p>
          <div class="dc-filters" role="group" aria-label="Filtrar por categoría">
            <span class="lbl">FILTRAR</span>
            ${chips.map(([k, t]) => `<button type="button" class="dc-chip ${state.filtro === k ? 'active' : ''}" data-filtro="${k}" aria-pressed="${state.filtro === k}">${t}</button>`).join('')}
          </div>
          <div class="row dc-grid" id="grid">${gridTpl()}</div>
        </section>`);
    },

    producto(id) {
      const p = byId(id);
      if (!p) { location.replace('#/catalogo'); return null; }
      const inCart = cart.has(p.id), q0 = inCart ? cart.qty(p.id) : 1;
      const accion = !p.disponible
        ? '<button type="button" class="btn dc-btn" disabled>Agotado por ahora</button>'
        : `<div class="dc-stepper" data-stepper data-max="${Math.min(p.stock, 99)}"><button type="button" data-step="-1" aria-label="Menos">−</button><output id="qty" aria-live="polite" aria-label="Cantidad">${q0}</output><button type="button" data-step="1" aria-label="Más">+</button></div>
           <button type="button" class="btn dc-btn" id="addBtn" data-id="${p.id}" data-price="${p.precio}" data-incart="${inCart ? 1 : 0}">${inCart ? 'Actualizar carrito' : 'Agregar al carrito'} · ${money(p.precio * q0)}</button>`;
      return wrap(`
        <div class="dc-crumb"><a href="#/catalogo">CATÁLOGO</a> / ${p.catNombre.toUpperCase()} / ${p.nombre.toUpperCase()}</div>
        <section class="row dc-detail">
          <div class="col-lg-6">
            <div class="dc-shot">
              <span class="dc-badge" ${p.disponible ? '' : 'style="background:#5E7787"'}>${p.disponible ? 'DISPONIBLE' : 'AGOTADO'}</span>
              <img src="${p.img}" alt="${esc(p.nombre)}, ${esc(p.cientifico)}" width="1000" height="563">
              <div class="cap dc-mono"><i></i>FOTOGRAFÍA DEL EJEMPLAR · ID ${p.lote}</div>
            </div>
          </div>
          <div class="col-lg-6 dc-info">
            <div class="dc-eyebrow">Ejemplar exótico</div>
            <h1>${esc(p.nombre)}</h1>
            <div class="sci">${esc(p.cientifico)} · ${esc(p.lugar)}</div>
            <div class="price">${money(p.precio)}</div>
            <hr>
            <p class="qlabel">Cantidad <span class="dc-stocknote ${p.stock <= 5 ? 'dc-low' : ''}">${p.stock > 0 ? (p.stock <= 5 ? '¡Quedan solo ' + p.stock + '!' : p.stock + ' disponibles') : 'Sin stock'}</span></p>
            <div class="dc-buy">${accion}</div>
            <div class="dc-trace">
              <div>
                <div class="t1">TRAZABILIDAD VERIFICADA</div>
                <div class="t2">Cooperativa ${esc(p.coop)}</div>
                <div class="t3">${esc(p.acl)}</div>
                <a href="#/trazabilidad/${p.lote}">Ver recorrido del lote ${p.lote}</a>
              </div>
              <div class="dc-check">${CHECK}</div>
            </div>
            <div class="dc-care">
              <h2>Perfil de cuidados</h2>
              <p>${esc(p.cuidados)}</p>
              <div class="dc-tags">${p.tags.map((t) => `<span class="dc-tag">${esc(t)}</span>`).join('')}</div>
            </div>
          </div>
        </section>`);
    },

    carrito() {
      const items = cart.items(), n = cart.units();
      if (!n) return wrap(`<section class="dc-cart-head"><h1 class="dc-title">Tu selección</h1><p class="dc-sub">Aún no has agregado ejemplares.</p><div class="mt-4">${emptyBox('Tu carrito está vacío', `Elige los ejemplares y las cantidades que quieras. Tu selección se reserva por ${RESERVA_MIN} minutos.`)}</div></section>`);
      return wrap(`
        <section class="dc-cart-head">
          <h1 class="dc-title">Tu selección</h1>
          <p class="dc-sub"><span id="cartUnits">${n} ${n === 1 ? 'ejemplar reservado' : 'ejemplares reservados'}</span> durante <span class="dc-timer" data-timer>${mmss(cart.left())}</span> minutos</p>
          <div class="row dc-two">
            <div class="col-lg-8">
              <div class="dc-panel dc-cart-list">
                <div class="hd"><span>PRODUCTO</span><span>CANTIDAD</span><span>TOTAL</span></div>
                ${items.map((p) => `
                  <div class="dc-item">
                    <img class="im" src="${p.img}" alt="${esc(p.nombre)}">
                    <div class="nm">
                      <a href="#/producto/${p.id}">${esc(p.nombre)}</a>
                      <span class="dc-mono">ID ${p.lote} · ${money(p.precio)} c/u</span>
                      <button type="button" class="rm" data-remove="${p.id}" aria-label="Quitar ${esc(p.nombre)} del carrito">Quitar</button>
                    </div>
                    <div class="q"><div class="dc-stepper sm" data-line="${p.id}" data-max="${Math.min(p.stock, 99)}"><button type="button" data-step="-1" aria-label="Menos ${esc(p.nombre)}" ${p.qty <= 1 ? 'disabled' : ''}>−</button><output aria-label="Cantidad de ${esc(p.nombre)}">${p.qty}</output><button type="button" data-step="1" aria-label="Más ${esc(p.nombre)}" ${p.qty >= Math.min(p.stock, 99) ? 'disabled' : ''}>+</button></div></div>
                    <div class="tot">${money(p.precio * p.qty)}</div>
                  </div>`).join('')}
                <div class="dc-cart-foot">
                  <a class="btn dc-btn dc-btn-quiet" href="#/catalogo">← Seguir agregando</a>
                  <button type="button" class="btn dc-btn dc-btn-quiet" id="vaciar">Vaciar carrito</button>
                </div>
              </div>
            </div>
            <div class="col-lg-4">
              <aside class="dc-panel dc-sum dc-sticky" aria-label="Resumen del pedido">
                <h2>Resumen</h2>
                <div class="dc-row"><span>Subtotal (<span id="sumUnits">${n}</span>)</span><b id="sumSub">${money(cart.subtotal())}</b></div>
                <div class="dc-row"><span>Transporte especializado</span><b>${money(cart.envio())}</b></div>
                <div class="dc-row"><span>Envío</span><span class="ok">Incluido</span></div>
                <hr>
                <div class="dc-total"><span>Total</span><span class="n" id="sumTotal">${money(cart.total())}</span></div>
                <a class="btn dc-btn dc-btn-block" href="#/pago">Continuar al pago</a>
                ${user ? '' : '<p class="fine" style="margin:12px 0 0;text-align:center;font-size:12px;color:var(--muted-2)">Necesitas una cuenta para pagar; tu carrito se conserva.</p>'}
                <div class="dc-safe"><div class="ico">${CHECK}</div><div><b>Entrega garantizada</b><span>Origen y temperatura aseguradas</span></div></div>
              </aside>
            </div>
          </div>
        </section>`);
    },

    async pago() {
      const items = cart.items();
      if (!items.length) { location.replace('#/carrito'); return null; }
      if (!user) { nextHash = '#/pago'; toast('Inicia sesión o crea tu cuenta para pagar.', 'ok'); location.replace('#/cuenta'); return null; }
      if (!perfilCache) { const { data: pf0 } = await sb.from('dc_perfiles').select('*').maybeSingle(); perfilCache = pf0 || {}; }
      const prof = perfilCache;
      const m = db.get('metodo', 'tarjeta');
      const f = (id, lbl, ph, extra = '') => `
        <div class="dc-field"><label for="${id}">${lbl}</label>
          <input id="${id}" name="${id}" type="text" value="${esc(prof[id] || '')}" placeholder="${ph}" ${extra} required aria-describedby="${id}-m">
          <div class="msg" id="${id}-m" role="alert"></div></div>`;
      const mt = (k, t, s) => `<button type="button" class="dc-method ${m === k ? 'sel' : ''}" data-method="${k}" aria-pressed="${m === k}"><i class="r"></i><span><b>${t}</b>${s ? `<small>${s}</small>` : ''}</span></button>`;
      return wrap(`
        <ol class="dc-steps" aria-label="Progreso de compra">
          <li class="on"><div class="c">1</div>Entrega</li>
          <li class="on"><div class="c">2</div>Pago</li>
          <li><div class="c">3</div>Confirmación</li>
        </ol>
        <form class="row dc-two" id="payForm" novalidate style="margin-top:0">
          <div class="col-lg-8">
            <div class="dc-panel dc-form">
              <h2>Datos de entrega</h2>
              <p class="hint">El transporte vivo se coordina con estos datos.</p>
              <div class="row dc-fields">
                <div class="col-md-6">${f('nombre', 'Nombre completo', 'Nombre y apellido', 'autocomplete="name"')}</div>
                <div class="col-md-6">${f('tel', 'Teléfono', '10 dígitos', 'inputmode="numeric" autocomplete="tel-national" maxlength="14"')}</div>
                <div class="col-12">${f('dir', 'Dirección', 'Calle, número y colonia', 'autocomplete="street-address"')}</div>
                <div class="col-md-4">${f('ciudad', 'Ciudad', 'Ciudad', 'autocomplete="address-level2"')}</div>
                <div class="col-md-4">${f('estado', 'Estado', 'Estado', 'autocomplete="address-level1"')}</div>
                <div class="col-md-4">${f('cp', 'Código postal', '5 dígitos', 'inputmode="numeric" maxlength="5" autocomplete="postal-code"')}</div>
              </div>
              <h3>Método de pago</h3>
              <div class="dc-methods" role="group" aria-label="Método de pago">
                ${mt('tarjeta', 'Tarjeta', 'Crédito o débito')}${mt('transferencia', 'Transferencia', 'SPEI')}${mt('recibir', 'Pago al recibir', 'Efectivo o terminal')}
              </div>
              <div id="metodoBox"></div>
              <div class="dc-form-err" id="formErr" role="alert" hidden>Revisa los campos marcados en rojo para continuar.</div>
            </div>
          </div>
          <div class="col-lg-4">
            <aside class="dc-panel dc-order dc-sticky" aria-label="Tu pedido">
              <h2>Tu pedido</h2>
              ${orderItems(items)}
              ${totals(cart.subtotal(), cart.envio(), cart.total())}
              <button type="submit" class="btn dc-btn dc-btn-block" id="pagar">Pagar y confirmar · ${money(cart.total())}</button>
              <p class="fine">🔒 Pago cifrado · Reserva <span class="dc-timer" data-timer>${mmss(cart.left())}</span></p>
            </aside>
          </div>
        </form>`);
    },

    async confirmacion(arg) {
      if (!user) { nextHash = '#/pedidos'; location.replace('#/cuenta'); return null; }
      const { data } = await sb.from('dc_pedidos').select('*, dc_pedido_items(*)').eq('id', decodeURIComponent(arg || '')).maybeSingle();
      if (!data) { location.replace('#/pedidos'); return null; }
      const o = normPedido(data);
      const c = o.cliente;
      return wrap(`
        <section class="row dc-confirm">
          <div class="col-lg-8">
            <div class="dc-ok-hero">
              <img class="bgimg" src="${o.items[0] ? o.items[0].img : 'img/rape-negro.jpg'}" alt="">
              <div class="txt">
                <div class="dc-ok-ico">${CHECK}</div>
                <h1>¡Pedido confirmado!</h1>
                <p>Tu ${o.items.length === 1 ? 'ejemplar quedó reservado' : 'selección quedó reservada'}. Recibirás seguimiento de bienestar y transporte especializado.</p>
                <div class="code">ORDEN #${esc(o.id)} · ${money(o.total)}</div>
                <div class="acts"><a class="btn dc-btn" href="#/">Volver al inicio →</a><a class="dc-btn-ghost" href="#/pedidos" style="min-height:44px">Mis pedidos</a></div>
              </div>
            </div>
            <div class="dc-panel dc-ship">
              <h2>Datos de entrega</h2>
              <dl>
                <dt>Nombre</dt><dd>${esc(c.nombre)}</dd>
                <dt>Teléfono</dt><dd>${esc(c.tel)}</dd>
                <dt>Dirección</dt><dd>${esc(c.dir)}, ${esc(c.ciudad)}, ${esc(c.estado)}, C.P. ${esc(c.cp)}</dd>
                <dt>Método de pago</dt><dd>${esc(o.metodo)}</dd>
                <dt>Fecha</dt><dd>${esc(o.fecha)}</dd>
              </dl>
            </div>
          </div>
          <div class="col-lg-4">
            <aside class="dc-panel dc-order" aria-label="Resumen del pedido confirmado">
              <h2>Tu pedido</h2>
              ${orderItems(o.items)}
              ${totals(o.subtotal, o.envio, o.total)}
              <a class="btn dc-btn dc-btn-block" href="#/catalogo">Seguir comprando</a>
              <p class="fine">Recibo enviado a tu correo</p>
            </aside>
          </div>
        </section>`);
    },

    async pedidos() {
      if (!user) { nextHash = '#/pedidos'; location.replace('#/cuenta'); return null; }
      const { data, error } = await sb.from('dc_pedidos').select('*, dc_pedido_items(*)').order('fecha', { ascending: false });
      if (error) throw error;
      const list = (data || []).map(normPedido);
      return wrap(`
        <section class="dc-catalog-head">
          <h1 class="dc-title">Mis pedidos</h1>
          <p class="dc-sub">Historial de compras de tu cuenta.</p>
          ${list.length ? `<div class="dc-orders">${list.map((o) => `
            <article class="dc-panel dc-ord">
              <header><h2>#${esc(o.id)}</h2><span class="dc-mono">${esc(o.fecha)} · ${esc(o.metodo)}</span></header>
              <div class="dc-order" style="padding:0;border:0;background:none">${orderItems(o.items)}
                <div class="dc-total" style="margin-top:18px"><span>Total</span><span class="n" style="font-size:26px">${money(o.total)}</span></div>
              </div>
            </article>`).join('')}</div>`
            : `<div class="mt-4">${emptyBox('Aún no tienes pedidos', 'Cuando confirmes una compra aparecerá aquí.')}</div>`}
        </section>`);
    },

    cuenta() {
      const visual = (titulo, texto) => `
        <div class="dc-auth-visual">
          <a class="dc-auth-brand" href="#/" aria-label="Ir al inicio"><img src="img/logo-256.png" width="52" height="52" alt=""><span class="dc-wordmark"><b>DEEPCATCH</b><i>MARKET</i></span></a>
          <div class="dc-auth-copy"><h2>${titulo}</h2><p>${texto}</p></div>
          <img class="dc-auth-fish" src="img/pez-hero.png" alt="" width="1100" height="561">
          <ul class="dc-auth-perks">
            <li><span>${CHECK}</span>Origen y lote verificados en cada ejemplar</li>
            <li><span>${CHECK}</span>Tu carrito te sigue en cualquier dispositivo</li>
            <li><span>${CHECK}</span>Historial de pedidos y datos de entrega guardados</li>
          </ul>
        </div>`;
      if (user) {
        return wrap(`
          <section class="dc-auth-wrap"><div class="dc-auth">
            ${visual('Bienvenido de vuelta', 'Tu cuenta guarda tu carrito, tus datos de entrega y tus pedidos.')}
            <div class="dc-auth-form">
              <span class="dc-eyebrow">Mi cuenta</span>
              <h1>Hola 👋</h1>
              <p class="dc-auth-sub">Sesión iniciada como<br><b style="overflow-wrap:anywhere">${esc(user.email)}</b></p>
              <div class="d-grid gap-3 mt-2">
                <a class="btn dc-btn dc-btn-lg" href="#/pedidos">Mis pedidos</a>
                <a class="btn dc-btn dc-btn-quiet dc-btn-lg" href="#/carrito">Ir a mi carrito</a>
                <button type="button" class="btn dc-btn dc-btn-quiet dc-btn-lg" id="logout">Cerrar sesión</button>
              </div>
            </div>
          </div></section>`);
      }
      const reg = authMode === 'registro';
      return wrap(`
        <section class="dc-auth-wrap"><div class="dc-auth">
          ${visual(reg ? 'Únete a DeepCatch' : 'Del mar profundo a tu casa', reg ? 'Crea tu cuenta gratis y reserva ejemplares únicos de cooperativas aliadas.' : 'Entra para reservar ejemplares únicos y seguir tus pedidos.')}
          <div class="dc-auth-form">
            <div class="dc-tabs" role="tablist" aria-label="Acceso">
              <button type="button" role="tab" class="dc-tab ${reg ? '' : 'on'}" data-mode="login" aria-selected="${!reg}">Entrar</button>
              <button type="button" role="tab" class="dc-tab ${reg ? 'on' : ''}" data-mode="registro" aria-selected="${reg}">Crear cuenta</button>
            </div>
            <h1>${reg ? 'Crea tu cuenta' : 'Bienvenido de vuelta'}</h1>
            <p class="dc-auth-sub">${reg ? 'Solo necesitas un correo y una contraseña.' : 'Inicia sesión para pagar y ver tus pedidos.'}</p>
            <form id="authForm" novalidate>
              <div class="dc-field"><label for="email">Correo electrónico</label>
                <input id="email" type="email" autocomplete="email" placeholder="tu@correo.com" required aria-describedby="email-m"><div class="msg" id="email-m" role="alert"></div></div>
              <div class="dc-field"><label for="password">Contraseña</label>
                <div class="dc-pass">
                  <input id="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" placeholder="${reg ? 'Mínimo 8 caracteres' : 'Tu contraseña'}" required aria-describedby="password-m">
                  <button type="button" class="dc-eye" id="eye" aria-label="Mostrar contraseña" aria-pressed="false">Ver</button>
                </div>
                <div class="msg" id="password-m" role="alert"></div></div>
              <div class="dc-form-err" id="authErr" role="alert" hidden></div>
              <div class="dc-method-note" id="authOk" role="status" hidden></div>
              <button class="btn dc-btn dc-btn-block dc-btn-lg" type="submit" id="authBtn">${reg ? 'Crear cuenta' : 'Entrar'}</button>
            </form>
            <p class="dc-auth-foot">${reg ? '¿Ya tienes cuenta?' : '¿Aún no tienes cuenta?'} <a href="#/cuenta" id="swapMode">${reg ? 'Entrar' : 'Crear cuenta'}</a></p>
          </div>
        </div></section>`);
    },
  };

  /* ===================== Validación del pago ===================== */
  function luhn(n) {
    if (n.length < 13 || n.length > 19) return false;
    let s = 0, alt = false;
    for (let i = n.length - 1; i >= 0; i--) { let d = +n[i]; if (alt) { d *= 2; if (d > 9) d -= 9; } s += d; alt = !alt; }
    return s % 10 === 0;
  }
  const RULES = {
    nombre: (v) => (v.trim().split(/\s+/).filter(Boolean).length >= 2 && v.trim().length >= 5 ? '' : 'Escribe tu nombre y apellido.'),
    tel: (v) => (digits(v).length === 10 ? '' : 'Ingresa un teléfono de 10 dígitos.'),
    dir: (v) => (v.trim().length >= 6 ? '' : 'Escribe calle, número y colonia.'),
    ciudad: (v) => (v.trim().length >= 2 ? '' : 'Indica la ciudad.'),
    estado: (v) => (v.trim().length >= 2 ? '' : 'Indica el estado.'),
    cp: (v) => (/^\d{5}$/.test(v.trim()) ? '' : 'El código postal tiene 5 dígitos.'),
    tarjeta: (v) => (luhn(digits(v)) ? '' : 'Número de tarjeta no válido.'),
    exp: (v) => { const m = /^(\d{2})\/(\d{2})$/.exec(v.trim()); if (!m) return 'Usa el formato MM/AA.'; const mm = +m[1], yy = 2000 + +m[2], now = new Date(); if (mm < 1 || mm > 12) return 'Mes no válido.'; return (yy > now.getFullYear() || (yy === now.getFullYear() && mm >= now.getMonth() + 1)) ? '' : 'La tarjeta está vencida.'; },
    cvv: (v) => (/^\d{3,4}$/.test(v.trim()) ? '' : 'Ingresa 3 o 4 dígitos.'),
    email: (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? '' : 'Escribe un correo válido.'),
  };
  function setMsg(input, msg) {
    input.classList.toggle('err', !!msg);
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    const m = document.getElementById(input.id + '-m'); if (m) m.textContent = msg;
  }

  function metodoBox(form) {
    const m = db.get('metodo', 'tarjeta'), box = $('#metodoBox', form);
    if (m === 'tarjeta') {
      box.innerHTML = `
        <div class="row dc-fields" style="margin-top:18px">
          <div class="col-12"><div class="dc-field"><label for="tarjeta">Número de tarjeta</label><input id="tarjeta" type="text" inputmode="numeric" autocomplete="cc-number" maxlength="23" placeholder="0000 0000 0000 0000" required aria-describedby="tarjeta-m"><div class="msg" id="tarjeta-m" role="alert"></div></div></div>
          <div class="col-6"><div class="dc-field"><label for="exp">Vence (MM/AA)</label><input id="exp" type="text" inputmode="numeric" autocomplete="cc-exp" maxlength="5" placeholder="MM/AA" required aria-describedby="exp-m"><div class="msg" id="exp-m" role="alert"></div></div></div>
          <div class="col-6"><div class="dc-field"><label for="cvv">CVV</label><input id="cvv" type="password" inputmode="numeric" autocomplete="cc-csc" maxlength="4" placeholder="•••" required aria-describedby="cvv-m"><div class="msg" id="cvv-m" role="alert"></div></div></div>
        </div>`;
      $('#tarjeta', form).addEventListener('input', (e) => { e.target.value = digits(e.target.value).slice(0, 19).replace(/(.{4})/g, '$1 ').trim(); });
      $('#exp', form).addEventListener('input', (e) => { let v = digits(e.target.value).slice(0, 4); if (v.length > 2) v = v.slice(0, 2) + '/' + v.slice(2); e.target.value = v; });
      $('#cvv', form).addEventListener('input', (e) => { e.target.value = digits(e.target.value).slice(0, 4); });
    } else if (m === 'transferencia') {
      box.innerHTML = '<p class="dc-method-note">Al confirmar, te mostraremos la CLABE para tu transferencia SPEI. El pedido se libera al acreditarse el pago dentro de tu tiempo de reserva.</p>';
    } else {
      box.innerHTML = '<p class="dc-method-note">Pagas al recibir tu pedido, en efectivo o con terminal. El transportista llevará cambio y terminal.</p>';
    }
  }

  const METODOS = { tarjeta: 'Tarjeta', transferencia: 'Transferencia SPEI', recibir: 'Pago al recibir' };

  function bindPago() {
    const form = $('#payForm');
    metodoBox(form);
    $$('[data-method]', form).forEach((b) => b.addEventListener('click', () => {
      db.set('metodo', b.dataset.method);
      $$('[data-method]', form).forEach((x) => { const on = x === b; x.classList.toggle('sel', on); x.setAttribute('aria-pressed', on); });
      metodoBox(form);
    }));
    $('#tel', form).addEventListener('input', (e) => { const d = digits(e.target.value).slice(0, 10); e.target.value = d.replace(/^(\d{2})(\d{4})(\d{0,4}).*/, (m, a, b, c) => [a, b, c].filter(Boolean).join(' ')) || d; });
    $('#cp', form).addEventListener('input', (e) => { e.target.value = digits(e.target.value).slice(0, 5); });
    $$('input', form).forEach((i) => i.addEventListener('blur', () => { if (RULES[i.id] && i.value) setMsg(i, RULES[i.id](i.value)); }));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const campos = ['nombre', 'tel', 'dir', 'ciudad', 'estado', 'cp'];
      const metodo = db.get('metodo', 'tarjeta');
      if (metodo === 'tarjeta') campos.push('tarjeta', 'exp', 'cvv');
      let first = null;
      campos.forEach((id) => { const i = $('#' + id, form); const msg = RULES[id](i.value); setMsg(i, msg); if (msg && !first) first = i; });
      $('#formErr').hidden = !first;
      if (first) { first.focus(); return; }
      if (!cart.ids().length) { toast('Tu carrito está vacío.', 'warn'); location.hash = '#/carrito'; return; }

      const btn = $('#pagar'); btn.disabled = true; btn.textContent = 'Procesando…';
      const val = (k) => $('#' + k, form).value.trim();
      const cliente = { nombre: val('nombre'), tel: val('tel'), dir: val('dir'), ciudad: val('ciudad'), estado: val('estado'), cp: val('cp') };
      try {
        perfilCache = { ...cliente };
        await sb.from('dc_perfiles').upsert({ id: user.id, ...cliente, updated_at: new Date().toISOString() });
        const { data: id, error } = await sb.rpc('dc_crear_pedido', { p_metodo: METODOS[metodo], p_cliente: cliente });
        if (error) throw error;
        cartLines = []; db.del('reserva'); badge();
        await loadProductos();
        location.hash = '#/confirmacion/' + encodeURIComponent(id);
      } catch (err) {
        toast(errMsg(err), 'warn');
        await Promise.all([loadProductos(), loadCart()]).catch(() => {});
        badge(); render();
      }
    });
  }

  function bindAuth() {
    const form = $('#authForm'); if (!form) return;
    $('#swapMode').addEventListener('click', (e) => { e.preventDefault(); authMode = authMode === 'login' ? 'registro' : 'login'; render(); });
    $$('[data-mode]').forEach((t) => t.addEventListener('click', () => { if (authMode !== t.dataset.mode) { authMode = t.dataset.mode; render(); } }));
    $('#eye').addEventListener('click', (e) => {
      const i = $('#password'), show = i.type === 'password';
      i.type = show ? 'text' : 'password'; e.currentTarget.textContent = show ? 'Ocultar' : 'Ver'; e.currentTarget.setAttribute('aria-pressed', show);
      e.currentTarget.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña');
    });
    setTimeout(() => $('#email') && $('#email').focus({ preventScroll: true }), 50);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('#email'), pass = $('#password');
      const me = RULES.email(email.value), mp = pass.value.length >= 8 ? '' : 'La contraseña debe tener al menos 8 caracteres.';
      setMsg(email, me); setMsg(pass, authMode === 'registro' ? mp : (pass.value ? '' : 'Escribe tu contraseña.'));
      if (me || (authMode === 'registro' ? mp : !pass.value)) return;
      const btn = $('#authBtn'), err = $('#authErr'), ok = $('#authOk');
      err.hidden = true; ok.hidden = true; btn.disabled = true;
      const txt = btn.textContent; btn.textContent = 'Un momento…';
      try {
        if (authMode === 'login') {
          const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
          if (error) throw error;
        } else {
          const { data, error } = await sb.auth.signUp({ email: email.value.trim(), password: pass.value });
          if (error) throw error;
          if (!data.session) {
            ok.textContent = 'Te enviamos un correo para confirmar tu cuenta. Confírmalo y luego inicia sesión.';
            ok.hidden = false; authMode = 'login';
          }
        }
      } catch (er) { err.textContent = errMsg(er); err.hidden = false; }
      btn.disabled = false; btn.textContent = txt;
    });
  }

  /* ===================== Actualización en el lugar ===================== */
  function paintCart() {
    cart.items().forEach((p) => {
      const box = $(`[data-line="${p.id}"]`); if (!box) return;
      $('output', box).textContent = p.qty;
      const bs = $$('button', box);
      bs[0].disabled = p.qty <= 1; bs[1].disabled = p.qty >= Math.min(p.stock, 99);
      const tot = $('.tot', box.closest('.dc-item')); if (tot) tot.textContent = money(p.precio * p.qty);
    });
    const n = cart.units(), put = (id, t) => { const e = document.getElementById(id); if (e) e.textContent = t; };
    put('cartUnits', `${n} ${n === 1 ? 'ejemplar reservado' : 'ejemplares reservados'}`);
    put('sumUnits', n); put('sumSub', money(cart.subtotal())); put('sumTotal', money(cart.total()));
    badge();
  }

  /* El stock cambia en vivo cuando alguien compra (Supabase Realtime) */
  function onStock(p) {
    const l = cartLines.find((x) => x.id === p.id);
    if (l && p.stock < 1) toast(`${p.nombre} se agotó y salió de tu carrito.`, 'warn');
    else if (l && l.qty > p.stock) { cart.set(p.id, p.stock); toast(`Ahora solo quedan ${p.stock} de ${p.nombre}; ajustamos tu cantidad.`, 'warn'); }
    badge();
    if (current === 'catalogo') { const g = $('#grid'); if (g) g.innerHTML = gridTpl(); }
    else if (current === 'producto' && location.hash.endsWith('/' + p.id)) {
      const st = $('[data-stepper]');
      if (p.stock < 1 || !st) { render(); return; }
      st.dataset.max = Math.min(p.stock, 99);
      const note = $('.dc-stocknote');
      if (note) { note.textContent = p.stock <= 5 ? '¡Quedan solo ' + p.stock + '!' : p.stock + ' disponibles'; note.classList.toggle('dc-low', p.stock <= 5); }
      st.dispatchEvent(new Event('restock'));
    } else if (current === 'carrito') { if (cart.ids().length) render(); else render(); }
    else if (current === '') render();
  }

  function startRealtime() {
    sb.channel('dc-productos')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'dc_productos' }, (pl) => {
        if (!pl.new || !pl.new.id) return;
        const nuevo = fromRow(pl.new), i = PRODUCTOS.findIndex((x) => x.id === nuevo.id);
        if (i < 0) return;
        PRODUCTOS[i] = nuevo;
        clearTimeout(rtTimer); rtTimer = setTimeout(() => onStock(nuevo), 120);
      })
      .subscribe((status) => { rtOk = status === 'SUBSCRIBED'; });
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState !== 'visible' || rtOk) return;
      try { await loadProductos(); } catch (e) { return; }
      if (['catalogo', 'carrito', ''].includes(current)) render();
    });
  }

  /* ===================== Enlaces de interfaz ===================== */
  function bind(name) {
    if (name === 'catalogo') {
      $$('[data-filtro]').forEach((b) => b.addEventListener('click', () => {
        state.filtro = b.dataset.filtro;
        $$('[data-filtro]').forEach((x) => { const on = x === b; x.classList.toggle('active', on); x.setAttribute('aria-pressed', on); });
        $('#grid').innerHTML = gridTpl();
      }));
    }
    if (name === 'carrito') {
      $$('[data-remove]').forEach((b) => b.addEventListener('click', () => {
        const p = byId(b.dataset.remove); cart.remove(p.id);
        toast(p.nombre + ' salió del carrito.', 'ok');
        if (!cart.ids().length) render(); else { b.closest('.dc-item').remove(); paintCart(); }
      }));
      const v = $('#vaciar');
      if (v) v.addEventListener('click', () => { cart.clear(); toast('Carrito vaciado.', 'ok'); render(); });
      $$('[data-line] [data-step]').forEach((b) => b.addEventListener('click', () => {
        const id = b.closest('[data-line]').dataset.line, p = byId(id), target = cart.qty(id) + +b.dataset.step;
        if (target > Math.min(p.stock, 99)) { toast(`Solo hay ${p.stock} disponibles de ${p.nombre}.`, 'warn'); return; }
        cart.set(id, target); paintCart();
      }));
    }
    if (name === 'producto') {
      const st = $('[data-stepper]'), btn = $('#addBtn');
      if (st && btn) {
        const out = $('#qty'), price = +btn.dataset.price, mx = () => +st.dataset.max;
        const paint = () => {
          const q = +out.textContent;
          $$('[data-step]', st).forEach((x) => { x.disabled = (+x.dataset.step < 0 && q <= 1) || (+x.dataset.step > 0 && q >= mx()); });
          btn.textContent = (btn.dataset.incart === '1' ? 'Actualizar carrito' : 'Agregar al carrito') + ' · ' + money(price * q);
        };
        $$('[data-step]', st).forEach((x) => x.addEventListener('click', () => { out.textContent = Math.max(1, Math.min(mx(), +out.textContent + +x.dataset.step)); paint(); }));
        st.addEventListener('restock', () => { if (+out.textContent > mx()) out.textContent = mx(); paint(); });
        btn.addEventListener('click', () => {
          const id = btn.dataset.id;
          cart.set(id, +out.textContent);
          btn.dataset.incart = '1'; paint();
          toast(`${byId(id).nombre} × ${out.textContent} en tu carrito.`, 'ok', { href: '#/carrito', text: 'Ver carrito' });
        });
        paint();
      }
    }
    if (name === 'pago') bindPago();
    if (name === 'cuenta') {
      bindAuth();
      const lo = $('#logout');
      if (lo) lo.addEventListener('click', async () => { await sb.auth.signOut(); });
    }
    if (name === 'trazabilidad') {
      $('#loteForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const i = $('#lote'), v = i.value.trim().toUpperCase();
        if (!v) { i.classList.add('err'); i.focus(); return; }
        const dest = '#/trazabilidad/' + encodeURIComponent(v);
        if (location.hash === dest) render(); else location.hash = dest;
      });
    }
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-add]');
    if (!b) return;
    const id = b.dataset.add, p = byId(id);
    if (!p) return;
    if (cart.has(id)) { location.hash = '#/carrito'; return; }
    b.disabled = true;
    const ok = await cart.set(id, 1);
    b.disabled = false;
    if (!ok) { toast('No pudimos agregar ' + p.nombre + '. Puede que se haya agotado.', 'warn'); await loadProductos().catch(() => {}); render(); return; }
    toast(p.nombre + ' se agregó a tu carrito.', 'ok', { href: '#/carrito', text: 'Ver carrito' });
    if (current === 'catalogo') {
      b.textContent = '✓'; b.classList.remove('dc-btn-quiet'); b.classList.add('dc-btn-in'); b.title = 'Ya está en el carrito'; b.setAttribute('aria-label', p.nombre + ' ya está en el carrito');
    } else render();
  });

  /* ===================== Router ===================== */
  const app = $('#app');
  const NAV = { '': 'inicio', catalogo: 'catalogo', producto: 'catalogo', 'como-funciona': 'como-funciona', trazabilidad: 'como-funciona', carrito: 'carrito', pago: 'carrito', pedidos: 'pedidos', confirmacion: 'pedidos', cuenta: 'cuenta' };
  const TITULOS = { catalogo: 'Catálogo', 'como-funciona': 'Cómo funciona', trazabilidad: 'Trazabilidad', carrito: 'Tu selección', pago: 'Pago', confirmacion: 'Pedido confirmado', pedidos: 'Mis pedidos', cuenta: 'Mi cuenta' };
  let current = '', renderId = 0, nextHash = '', authMode = 'login', rtOk = false, rtTimer = null;
  const NEED_FRESH = ['catalogo', 'producto', 'carrito', 'pago', 'trazabilidad', ''];

  function errorView(e) {
    console.error(e);
    return wrap(`<div class="dc-page">${emptyBox('No pudimos cargar la tienda', esc(errMsg(e)) + ' Revisa tu conexión e inténtalo de nuevo.', '<button type="button" class="btn dc-btn dc-btn-lg" id="retry">Reintentar</button>')}</div>`);
  }

  async function render(fresh = false) {
    const my = ++renderId;
    const parts = location.hash.replace(/^#\/?/, '').split('/');
    const name = parts[0] || '';
    const arg = parts.slice(1).join('/');
    const fn = name === '' ? views.inicio : views[name];
    if (!fn) { location.replace('#/'); return; }
    let html;
    try {
      if (fresh && !rtOk && NEED_FRESH.includes(name)) await loadProductos().catch(() => {});
      html = await fn(arg);
    } catch (e) { html = errorView(e); }
    if (my !== renderId) return;      // otra navegación ganó
    if (html == null) return;         // la vista redirigió
    current = name;
    app.innerHTML = html;
    const retry = $('#retry'); if (retry) retry.addEventListener('click', async () => { await Promise.all([loadProductos(), loadCart()]).catch(() => {}); render(); });
    const p = name === 'producto' ? byId(arg) : null;
    document.title = (p ? p.nombre : TITULOS[name] || 'Inicio') + ' · DeepCatch Market';
    $$('.dc-link, .dc-btn-cart').forEach((a) => {
      const on = a.dataset.route === NAV[name];
      if (a.classList.contains('dc-link')) a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    const menu = $('#dcMenu');
    if (menu && menu.classList.contains('show')) bootstrap.Collapse.getOrCreateInstance(menu).hide();
    badge();
    bind(name);
    tick();
  }

  let last = '';
  window.addEventListener('hashchange', () => {
    const k = location.hash.split('/')[0] + '/' + (location.hash.split('/')[1] || '');
    render(k !== last);
    if (k !== last) { window.scrollTo(0, 0); app.focus({ preventScroll: true }); }
    last = k;
  });

  /* Cambios de sesión (entrar, salir, otra pestaña) */
  sb.auth.onAuthStateChange((event, session) => {
    const nuevo = session ? session.user : null;
    if ((nuevo && user && nuevo.id === user.id) || (!nuevo && !user)) return;
    user = nuevo; perfilCache = null;
    setTimeout(async () => {
      try { await loadCart(); } catch (e) { /* se reintenta al navegar */ }
      renderNav(); badge();
      if (user && !['pago', 'confirmacion'].includes(current) && ['cuenta'].includes(current)) {
        const dest = nextHash || '#/'; nextHash = ''; toast('Sesión iniciada.', 'ok');
        if (location.hash === dest) render(); else location.hash = dest;
      } else if (!user && ['pedidos', 'pago', 'confirmacion', 'cuenta'].includes(current)) {
        authMode = 'login'; if (location.hash === '#/cuenta') render(); else location.hash = '#/cuenta';
      } else render();
    }, 0);
  });

  setInterval(tick, 1000);

  (async function init() {
    app.innerHTML = '<div class="container-xxl dc-container"><p class="dc-sub" style="padding:60px 0" role="status">Cargando tienda…</p></div>';
    try {
      const { data } = await sb.auth.getSession();
      user = data.session ? data.session.user : null;
      await loadProductos();
      await loadCart();
    } catch (e) { app.innerHTML = errorView(e); const r = $('#retry'); if (r) r.addEventListener('click', () => location.reload()); renderNav(); return; }
    renderNav(); badge(); render(); startRealtime();
  })();
})();
