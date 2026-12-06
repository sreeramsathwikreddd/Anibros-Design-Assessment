(() => {
  const API = "";
  const state = {
    user: null,
    token: localStorage.getItem("ad_token") || "",
    meta: { categories: [], plans: {} },
    filters: { q: "", category: "", minPrice: "", maxPrice: "", inStock: "", sort: "newest" },
    products: [],
    cart: JSON.parse(localStorage.getItem("ad_cart") || "[]"),
    wishlist: [],
    ai: [],
    rangeFrom: isoDate(daysAgo(13)),
    rangeTo: isoDate(new Date()),
  };

  function isoDate(d) {
    return new Date(d).toISOString().slice(0, 10);
  }
  function daysAgo(n) {
    return new Date(Date.now() - n * 86400000);
  }
  function inr(n) {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n || 0);
  }
  function hash() {
    return location.hash.replace(/^#/, "") || "/";
  }
  function go(path) {
    location.hash = path.startsWith("#") ? path : `#${path}`;
  }
  function saveCart() {
    localStorage.setItem("ad_cart", JSON.stringify(state.cart));
    syncBadges();
  }
  function cartQty() {
    return state.cart.reduce((a, i) => a + i.qty, 0);
  }
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function api(path, opts = {}) {
    const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const res = await fetch(`${API}${path}`, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || res.statusText);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function syncBadges() {
    const c = document.getElementById("cartCount");
    const w = document.getElementById("wishCount");
    const n = cartQty();
    c.textContent = n;
    c.classList.toggle("hidden", !n);
    const wn = state.wishlist.length;
    w.textContent = wn;
    w.classList.toggle("hidden", !wn);
    const btn = document.getElementById("authBtn");
    btn.textContent = state.user ? state.user.name.split(" ")[0] : "Sign in";
  }

  async function boot() {
    try {
      state.meta = await api("/api/meta");
    } catch {
      toast("Cannot reach API. Is the server running?", "err");
    }
    if (state.token) {
      try {
        const me = await api("/api/me");
        state.user = me.user;
        if (state.user.role === "CUSTOMER") {
          const w = await api("/api/wishlist");
          state.wishlist = w.items.map((i) => i.id);
        }
      } catch {
        state.token = "";
        localStorage.removeItem("ad_token");
      }
    }
    bindChrome();
    syncBadges();
    route();
  }

  function bindChrome() {
    document.getElementById("searchForm").onsubmit = (e) => {
      e.preventDefault();
      state.filters.q = document.getElementById("q").value.trim();
      go("/");
      route();
    };
    document.querySelectorAll("[data-nav]").forEach((el) => {
      el.onclick = () => {
        const n = el.dataset.nav;
        const map = {
          catalogue: "/",
          wishlist: "/wishlist",
          cart: "/cart",
          orders: "/orders",
          assistant: "/assistant",
          seller: "/seller",
          admin: "/admin",
          auth: state.user ? "/account" : "/auth/customer",
        };
        if (n === "assistant") {
          document.getElementById("aiDock").classList.remove("hidden");
          go("/assistant");
        }
        go(map[n] || "/");
      };
    });
    document.getElementById("aiClose").onclick = () => document.getElementById("aiDock").classList.add("hidden");
    document.getElementById("aiForm").onsubmit = (e) => {
      e.preventDefault();
      sendAi();
    };
    window.addEventListener("hashchange", route);
  }

  function toast(msg, kind = "ok") {
    const app = document.getElementById("app");
    const n = document.createElement("div");
    n.className = `notice ${kind}`;
    n.textContent = msg;
    app.prepend(n);
    setTimeout(() => n.remove(), 5000);
  }

  function needRole(role, signPath) {
    if (!state.user) {
      go(signPath);
      return false;
    }
    if (state.user.role !== role) {
      document.getElementById("app").innerHTML = `<div class="page"><div class="panel notice err">This workspace is for ${role} accounts. You are signed in as ${esc(state.user.role)}.</div></div>`;
      return false;
    }
    return true;
  }

  async function route() {
    const path = hash();
    const app = document.getElementById("app");
    document.getElementById("modalRoot").innerHTML = "";
    if (path === "/" || path.startsWith("/?")) return renderCatalogue(app);
    if (path.startsWith("/product/")) return renderProduct(app, path.split("/")[2]);
    if (path === "/cart") return renderCart(app);
    if (path === "/wishlist") return renderWishlist(app);
    if (path === "/checkout") return renderCheckout(app);
    if (path === "/orders") return renderOrders(app);
    if (path === "/account" || path === "/profile") return renderProfile(app);
    if (path.startsWith("/auth")) return renderAuth(app, path);
    if (path.startsWith("/seller")) return renderSeller(app, path);
    if (path.startsWith("/admin")) return renderAdmin(app, path);
    if (path === "/assistant") {
      document.getElementById("aiDock").classList.remove("hidden");
      return renderCatalogue(app);
    }
    return renderCatalogue(app);
  }

  async function renderCatalogue(app) {
    app.innerHTML = `<div class="layout"><aside class="filters" id="filterBox"></aside><section><div class="toolbar"><h2 style="margin:0;font-family:'Source Serif 4',serif">Catalogue</h2><span class="muted" id="resultMeta"></span></div><div class="grid" id="grid"><div class="empty">Loading live catalogue…</div></div></section></div>`;
    drawFilters();
    const p = new URLSearchParams({
      q: state.filters.q,
      category: state.filters.category,
      minPrice: state.filters.minPrice,
      maxPrice: state.filters.maxPrice,
      inStock: state.filters.inStock,
      sort: state.filters.sort,
      limit: 48,
    });
    try {
      const data = await api(`/api/products?${p}`);
      state.products = data.items;
      document.getElementById("resultMeta").textContent = `${data.total} products`;
      const grid = document.getElementById("grid");
      if (!data.items.length) {
        grid.innerHTML = `<div class="empty">No products match these filters. Held sellers and held SKUs are already excluded.</div>`;
        return;
      }
      grid.innerHTML = data.items.map(productCard).join("");
      grid.querySelectorAll("[data-open]").forEach((el) => {
        el.onclick = () => go(`/product/${el.dataset.open}`);
      });
      data.items.forEach((item) => {
        api("/api/events", { method: "POST", body: { type: "impression", productId: item.id } }).catch(() => {});
      });
    } catch (e) {
      document.getElementById("grid").innerHTML = `<div class="notice err">${esc(e.message)}</div>`;
    }
  }

  function drawFilters() {
    const cats = (state.meta.categories || []).map((c) => `<option ${state.filters.category === c ? "selected" : ""}>${esc(c)}</option>`).join("");
    document.getElementById("filterBox").innerHTML = `
      <h3>Filters</h3>
      <label>Category</label>
      <select id="fCat"><option value="">All</option>${cats}</select>
      <label>Min price (INR)</label>
      <input id="fMin" type="number" min="0" value="${esc(state.filters.minPrice)}" />
      <label>Max price (INR)</label>
      <input id="fMax" type="number" min="0" value="${esc(state.filters.maxPrice)}" />
      <label>Availability</label>
      <select id="fStock">
        <option value="">Any</option>
        <option value="true" ${state.filters.inStock === "true" ? "selected" : ""}>In stock</option>
        <option value="false" ${state.filters.inStock === "false" ? "selected" : ""}>Out of stock</option>
      </select>
      <label>Sort</label>
      <select id="fSort">
        <option value="newest">Newest</option>
        <option value="price_asc" ${state.filters.sort === "price_asc" ? "selected" : ""}>Price: low to high</option>
        <option value="price_desc" ${state.filters.sort === "price_desc" ? "selected" : ""}>Price: high to low</option>
        <option value="name" ${state.filters.sort === "name" ? "selected" : ""}>Name</option>
        <option value="stock" ${state.filters.sort === "stock" ? "selected" : ""}>Stock</option>
      </select>
      <div class="row" style="margin-top:12px">
        <button class="btn" id="fApply">Apply</button>
        <button class="ghost" id="fClear">Clear</button>
      </div>
      <p class="muted" style="margin-top:12px;font-size:0.8rem">Storefront hides held products and every SKU from held sellers.</p>`;
    document.getElementById("fApply").onclick = () => {
      state.filters.category = document.getElementById("fCat").value;
      state.filters.minPrice = document.getElementById("fMin").value;
      state.filters.maxPrice = document.getElementById("fMax").value;
      state.filters.inStock = document.getElementById("fStock").value;
      state.filters.sort = document.getElementById("fSort").value;
      renderCatalogue(document.getElementById("app"));
    };
    document.getElementById("fClear").onclick = () => {
      state.filters = { q: "", category: "", minPrice: "", maxPrice: "", inStock: "", sort: "newest" };
      document.getElementById("q").value = "";
      renderCatalogue(document.getElementById("app"));
    };
  }

  function productCard(p) {
    return `<article class="card" data-open="${p.id}">
      <img src="${esc(p.images[0] || "")}" alt="${esc(p.name)}" />
      <div class="body">
        <div class="cat">${esc(p.category)} · ${esc(p.storeName)}</div>
        <strong>${esc(p.name)}</strong>
        <div class="price">${p.minPrice === p.maxPrice ? inr(p.minPrice) : `${inr(p.minPrice)} – ${inr(p.maxPrice)}`}</div>
        <div class="stock ${p.inStock ? "ok" : "out"}">${p.inStock ? `${p.stock} in stock` : "Out of stock"}</div>
      </div>
    </article>`;
  }

  async function renderProduct(app, id) {
    app.innerHTML = `<div class="page"><div class="panel">Loading product…</div></div>`;
    try {
      const { product: p } = await api(`/api/products/${id}`);
      const wished = state.wishlist.includes(p.id);
      app.innerHTML = `<div class="page"><div class="panel">
        <div class="modal-hero">
          <div>
            <img id="heroImg" src="${esc(p.images[0] || "")}" alt="${esc(p.name)}" />
            <div class="thumbs">${p.images.map((im, i) => `<img class="${i === 0 ? "on" : ""}" src="${esc(im)}" data-im />`).join("")}</div>
          </div>
          <div class="pad">
            <div class="cat">${esc(p.category)}</div>
            <h2 style="margin:6px 0 4px;font-family:'Source Serif 4',serif">${esc(p.name)}</h2>
            <p class="muted">Sold by ${esc(p.storeName)}</p>
            <p>${esc(p.description)}</p>
            <label class="muted">Variant</label>
            <select id="varSel">${p.variants.map((v) => `<option value="${v.id}">${esc(v.name)} — ${inr(v.price)} (${v.stock} in stock)</option>`).join("")}</select>
            <div class="row" style="margin-top:12px">
              <input id="qty" type="number" min="1" value="1" style="width:80px;padding:8px;border:1px solid var(--line);border-radius:10px" />
              <button class="btn" id="addCart">Add to cart</button>
              <button class="ghost" id="addWish">${wished ? "Remove wishlist" : "Wishlist"}</button>
            </div>
            ${p.onHold ? `<div class="notice">This SKU is on administrative hold.</div>` : ""}
          </div>
        </div>
        <div class="pad">
          <h3>Specifications</h3>
          <table>${Object.entries(p.specs || {}).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("") || "<tr><td>No extra specs listed.</td></tr>"}</table>
        </div>
      </div></div>`;
      app.querySelectorAll("[data-im]").forEach((im) => {
        im.onclick = () => {
          document.getElementById("heroImg").src = im.src;
          app.querySelectorAll("[data-im]").forEach((x) => x.classList.remove("on"));
          im.classList.add("on");
        };
      });
      document.getElementById("addCart").onclick = () => {
        const vid = document.getElementById("varSel").value;
        const v = p.variants.find((x) => x.id === vid);
        const qty = Math.max(1, Number(document.getElementById("qty").value || 1));
        if (!v || v.stock < 1) return toast("This variant is out of stock", "err");
        const line = state.cart.find((c) => c.variantId === vid);
        if (line) line.qty = Math.min(v.stock, line.qty + qty);
        else {
          state.cart.push({
            productId: p.id,
            variantId: v.id,
            name: p.name,
            variantName: v.name,
            image: p.images[0],
            unitPrice: v.price,
            qty: Math.min(qty, v.stock),
            sku: v.sku,
          });
        }
        state.checkoutKey = "";
        saveCart();
        api("/api/events", { method: "POST", body: { type: "cart_add", productId: p.id } }).catch(() => {});
        toast("Added to cart");
      };
      document.getElementById("addWish").onclick = async () => {
        if (!state.user || state.user.role !== "CUSTOMER") return go("/auth/customer");
        try {
          const r = await api(`/api/wishlist/${p.id}`, { method: "POST" });
          state.wishlist = r.wishlist;
          syncBadges();
          toast(r.added ? "Saved to wishlist" : "Removed from wishlist");
          renderProduct(app, id);
        } catch (e) {
          toast(e.message, "err");
        }
      };
    } catch (e) {
      app.innerHTML = `<div class="page"><div class="notice err">${esc(e.message)}</div></div>`;
    }
  }

  async function renderCart(app) {
    if (!state.cart.length) {
      app.innerHTML = `<div class="page"><div class="panel empty">Your cart is empty. <a href="#/">Browse the catalogue</a>.</div></div>`;
      return;
    }
    try {
      const v = await api("/api/cart/validate", { method: "POST", body: { items: state.cart } });
      const nextCart = v.items.filter((i) => i.available).map((i) => ({
        productId: i.productId,
        variantId: i.variantId,
        name: i.name,
        variantName: i.variantName,
        image: i.image,
        unitPrice: i.unitPrice,
        qty: i.qty,
        sku: i.sku,
      }));
      const changed = JSON.stringify(nextCart) !== JSON.stringify(state.cart);
      state.cart = nextCart;
      if (changed) state.checkoutKey = "";
      saveCart();
      const dropped = v.items.filter((i) => !i.available);
      const total = state.cart.reduce((a, i) => a + i.qty * i.unitPrice, 0);
      app.innerHTML = `<div class="page"><div class="panel">
        <h2>Cart</h2>
        ${dropped.length ? `<div class="notice">Removed unavailable or held items.</div>` : ""}
        ${state.cart.map((i, idx) => `<div class="cart-line">
          <img src="${esc(i.image)}" alt="" style="width:64px;height:48px;object-fit:cover;border-radius:8px" />
          <div><strong>${esc(i.name)}</strong><div class="muted">${esc(i.variantName)}</div>
            <input data-qty="${idx}" type="number" min="1" value="${i.qty}" style="width:70px;margin-top:6px" /></div>
          <div>${inr(i.qty * i.unitPrice)}<br/><button class="ghost" data-rm="${idx}">Remove</button></div>
        </div>`).join("")}
        <div class="toolbar"><strong>Total ${inr(total)}</strong><button class="btn" id="toCheck">Checkout</button></div>
      </div></div>`;
      app.querySelectorAll("[data-qty]").forEach((el) => {
        el.onchange = () => {
          state.cart[Number(el.dataset.qty)].qty = Math.max(1, Number(el.value || 1));
          state.checkoutKey = "";
          saveCart();
          renderCart(app);
        };
      });
      app.querySelectorAll("[data-rm]").forEach((el) => {
        el.onclick = () => {
          state.cart.splice(Number(el.dataset.rm), 1);
          state.checkoutKey = "";
          saveCart();
          renderCart(app);
        };
      });
      document.getElementById("toCheck").onclick = () => go("/checkout");
    } catch (e) {
      app.innerHTML = `<div class="page notice err">${esc(e.message)}</div>`;
    }
  }

  async function renderWishlist(app) {
    if (!needRole("CUSTOMER", "/auth/customer")) return;
    try {
      const data = await api("/api/wishlist");
      state.wishlist = data.items.map((i) => i.id);
      syncBadges();
      app.innerHTML = `<div class="page"><h2>Wishlist</h2><div class="grid">${data.items.map(productCard).join("") || `<div class="empty">No saved products.</div>`}</div></div>`;
      app.querySelectorAll("[data-open]").forEach((el) => {
        el.onclick = () => go(`/product/${el.dataset.open}`);
      });
    } catch (e) {
      app.innerHTML = `<div class="page notice err">${esc(e.message)}</div>`;
    }
  }

  async function renderCheckout(app) {
    if (!needRole("CUSTOMER", "/auth/customer")) return;
    if (state.user.status !== "ACTIVE") {
      app.innerHTML = `<div class="page notice">Your customer account is on hold: ${esc(state.user.holdReason || "contact admin")}</div>`;
      return;
    }
    if (!state.cart.length) return go("/cart");
    const total = state.cart.reduce((a, i) => a + i.qty * i.unitPrice, 0);
    // Stable per-checkout-attempt key: prevents double-submit oversell/duplicates,
    // but a fresh key is generated for each new checkout attempt.
    if (!state.checkoutKey) state.checkoutKey = `chk-${state.user.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    app.innerHTML = `<div class="page"><div class="panel">
      <h2>Checkout</h2>
      <p>Total due: <strong>${inr(total)}</strong></p>
      <div class="field"><span>Delivery address</span><textarea id="addr" rows="3">${esc(state.user.address || "")}</textarea></div>
      <div class="field"><span>Note (optional)</span><input id="note" /></div>
      <button class="btn" id="pay">Place order</button>
      <p class="muted">Orders use an idempotency key so a double click or retry cannot charge stock twice.</p>
    </div></div>`;
    document.getElementById("pay").onclick = async () => {
      const key = state.checkoutKey;
      try {
        document.getElementById("pay").disabled = true;
        const r = await api("/api/checkout", {
          method: "POST",
          body: { items: state.cart, address: document.getElementById("addr").value, note: document.getElementById("note").value, idempotencyKey: key },
        });
        state.cart = [];
        state.checkoutKey = "";
        saveCart();
        toast(r.replay ? "Existing order returned (idempotent replay)" : "Order placed");
        go("/orders");
      } catch (e) {
        toast(e.message, "err");
        document.getElementById("pay").disabled = false;
      }
    };
  }

  function fulfilmentBar(o) {
    return `<div class="progress" title="${o.progress}%"><i style="width:${o.progress}%"></i></div><div class="muted">${esc(o.status)} · ${o.progress}%</div>`;
  }

  async function renderOrders(app) {
    if (!needRole("CUSTOMER", "/auth/customer")) return;
    try {
      const { orders } = await api("/api/orders");
      app.innerHTML = `<div class="page"><h2>Order history</h2>${
        orders
          .map(
            (o) => `<div class="panel" style="margin-bottom:12px">
          <div class="toolbar"><strong>#${esc(o.id.slice(-8))}</strong><span>${new Date(o.createdAt).toLocaleString()} · ${inr(o.total)}</span></div>
          ${fulfilmentBar(o)}
          ${o.items.map((i) => `<div class="muted">${esc(i.name)} · ${esc(i.variantName)} × ${i.qty} · ${esc(i.fulfilment)}</div>`).join("")}
          <div class="muted">Ship to ${esc(o.address)}</div>
        </div>`
          )
          .join("") || `<div class="empty">No orders yet.</div>`
      }</div>`;
    } catch (e) {
      app.innerHTML = `<div class="page notice err">${esc(e.message)}</div>`;
    }
  }

  async function renderProfile(app) {
    if (!state.user) return go("/auth/customer");
    app.innerHTML = `<div class="page"><div class="panel">
      <h2>Account</h2>
      <p>${esc(state.user.name)} · ${esc(state.user.role)} · ${esc(state.user.status)}</p>
      <div class="field"><span>Name</span><input id="nm" value="${esc(state.user.name)}" /></div>
      <div class="field"><span>Phone</span><input id="ph" value="${esc(state.user.phone)}" /></div>
      <div class="field"><span>Address</span><textarea id="ad">${esc(state.user.address)}</textarea></div>
      <div class="row">
        <button class="btn" id="saveP">Save</button>
        <button class="ghost" id="out">Sign out</button>
      </div>
    </div></div>`;
    document.getElementById("saveP").onclick = async () => {
      try {
        const r = await api("/api/me", { method: "PATCH", body: { name: nm.value, phone: ph.value, address: ad.value } });
        state.user = r.user;
        toast("Profile updated");
        syncBadges();
      } catch (e) {
        toast(e.message, "err");
      }
    };
    document.getElementById("out").onclick = () => {
      state.user = null;
      state.token = "";
      localStorage.removeItem("ad_token");
      syncBadges();
      go("/");
    };
  }

  function renderAuth(app, path) {
    const role = path.includes("seller") ? "SELLER" : path.includes("admin") ? "ADMIN" : "CUSTOMER";
    const isAdmin = role === "ADMIN";
    app.innerHTML = `<div class="page"><div class="row" style="margin-bottom:12px">
      <button class="chip ${role === "CUSTOMER" ? "active" : ""}" data-a="#/auth/customer">Customer</button>
      <button class="chip ${role === "SELLER" ? "active" : ""}" data-a="#/auth/seller">Seller</button>
      <button class="chip ${role === "ADMIN" ? "active" : ""}" data-a="#/auth/admin">Administrator</button>
    </div>
    <div class="auth-grid">
      <div class="panel">
        <h2>${isAdmin ? "Administrator sign-in" : `${role[0] + role.slice(1).toLowerCase()} sign-in`}</h2>
        <div class="field"><span>Email</span><input id="le" type="email" /></div>
        <div class="field"><span>Password</span><input id="lp" type="password" /></div>
        <button class="btn" id="login">Sign in</button>
      </div>
      ${
        isAdmin
          ? `<div class="panel"><p class="muted">Admin accounts are provisioned, not self-registered. Use the seeded administrator credentials from the README.</p></div>`
          : `<div class="panel">
        <h2>Create ${role.toLowerCase()} account</h2>
        <div class="field"><span>Name</span><input id="rn" /></div>
        <div class="field"><span>Email</span><input id="re" type="email" /></div>
        <div class="field"><span>Password (8+ chars)</span><input id="rp" type="password" /></div>
        <div class="field"><span>Phone</span><input id="rph" /></div>
        <div class="field"><span>Address</span><input id="rad" /></div>
        <button class="btn alt" id="reg">Register as ${role.toLowerCase()}</button>
      </div>`
      }
    </div></div>`;
    app.querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => go(b.dataset.a.replace("#", ""))));
    document.getElementById("login").onclick = async () => {
      try {
        const r = await api("/api/auth/login", { method: "POST", body: { email: le.value, password: lp.value, expectedRole: role } });
        await afterAuth(r, role);
      } catch (e) {
        toast(e.message, "err");
      }
    };
    const reg = document.getElementById("reg");
    if (reg) {
      reg.onclick = async () => {
        try {
          const r = await api("/api/auth/register", {
            method: "POST",
            body: { name: rn.value, email: re.value, password: rp.value, phone: rph.value, address: rad.value, role },
          });
          await afterAuth(r, role);
        } catch (e) {
          toast(e.message, "err");
        }
      };
    }
  }

  async function afterAuth(r, role) {
    state.token = r.token;
    state.user = r.user;
    localStorage.setItem("ad_token", r.token);
    if (state.user.role === "CUSTOMER") {
      try {
        const w = await api("/api/wishlist");
        state.wishlist = w.items.map((i) => i.id);
      } catch {
        state.wishlist = [];
      }
    } else {
      state.wishlist = [];
    }
    syncBadges();
    if (role === "SELLER") go("/seller");
    else if (role === "ADMIN") go("/admin");
    else go("/");
  }

  function rangeControls() {
    return `<div class="row">
      <label class="muted">From <input type="date" id="from" value="${state.rangeFrom}" /></label>
      <label class="muted">To <input type="date" id="to" value="${state.rangeTo}" /></label>
      <button class="ghost" id="applyRange">Update range</button>
    </div>`;
  }

  function bindRange(reload) {
    const btn = document.getElementById("applyRange");
    if (!btn) return;
    btn.onclick = () => {
      state.rangeFrom = document.getElementById("from").value;
      state.rangeTo = document.getElementById("to").value;
      reload();
    };
  }

  function drawLine(canvas, series, color = "#1f4d3a") {
    const ctx = canvas.getContext("2d");
    const w = (canvas.width = canvas.clientWidth * 2);
    const h = (canvas.height = canvas.clientHeight * 2);
    ctx.clearRect(0, 0, w, h);
    const vals = series.map((s) => s.value);
    const max = Math.max(1, ...vals);
    ctx.strokeStyle = "#e4ddd3";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(40, h - 30);
    ctx.lineTo(w - 10, h - 30);
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.beginPath();
    series.forEach((s, i) => {
      const x = 40 + (i / Math.max(1, series.length - 1)) * (w - 60);
      const y = h - 30 - (s.value / max) * (h - 50);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  function drawBars(canvas, rows, labelKey, valueKey) {
    const ctx = canvas.getContext("2d");
    const w = (canvas.width = canvas.clientWidth * 2);
    const h = (canvas.height = canvas.clientHeight * 2);
    ctx.clearRect(0, 0, w, h);
    const max = Math.max(1, ...rows.map((r) => r[valueKey] || 0));
    const bw = (w - 50) / Math.max(1, rows.length);
    rows.forEach((r, i) => {
      const bh = ((r[valueKey] || 0) / max) * (h - 50);
      ctx.fillStyle = i % 2 ? "#b23a1a" : "#1f4d3a";
      ctx.fillRect(40 + i * bw + 6, h - 30 - bh, bw - 12, bh);
    });
  }

  async function renderSeller(app) {
    if (!needRole("SELLER", "/auth/seller")) return;
    app.innerHTML = `<div class="page"><p>Loading seller workspace…</p></div>`;
    try {
      const [store, products, orders, analytics] = await Promise.all([
        api("/api/seller/store"),
        api("/api/seller/products"),
        api("/api/seller/orders"),
        api(`/api/seller/analytics?from=${state.rangeFrom}&to=${state.rangeTo}`),
      ]);
      const heldBanner = store.held ? `<div class="notice">Store is on hold: ${esc(store.holdReason)}. Creating products, editing catalogue, and fulfilment updates are blocked until an administrator restores the account.</div>` : "";
      app.innerHTML = `<div class="page">
        <div class="toolbar"><h2 style="margin:0">Seller workspace</h2>${rangeControls()}</div>
        ${heldBanner}
        <div class="kpis">
          ${kpi("Revenue", inr(analytics.totals.revenue))}
          ${kpi("Units sold", analytics.totals.unitsSold)}
          ${kpi("Orders (events)", analytics.totals.orders)}
          ${kpi("Impressions", analytics.totals.impressions)}
          ${kpi("Detail views", analytics.totals.detail_view)}
          ${kpi("Cart adds", analytics.totals.cart_add)}
          ${kpi("Wishlist adds", analytics.totals.wishlist_add)}
          ${kpi("Conversion", analytics.conversionPct + "%")}
          ${kpi("Plan", `${store.plan.label} · ${store.productCount}/${store.plan.maxProducts} products`)}
        </div>
        <div class="split" style="margin:16px 0">
          <div class="panel"><h3>Revenue trend</h3><canvas class="chart" id="revChart"></canvas></div>
          <div class="panel"><h3>Interest</h3><canvas class="chart" id="intChart"></canvas></div>
        </div>
        <div class="panel" style="margin-bottom:16px">
          <h3>Store & plan</h3>
          <div class="field"><span>Store name</span><input id="stName" value="${esc(store.store.name)}" /></div>
          <div class="field"><span>Description</span><textarea id="stDesc">${esc(store.store.description)}</textarea></div>
          <div class="row">
            <button class="btn" id="saveStore">Save store</button>
            <button class="chip ${store.plan.id === "FREE" ? "active" : ""}" data-plan="FREE">Free plan</button>
            <button class="chip ${store.plan.id === "GROWTH" ? "active" : ""}" data-plan="GROWTH">Growth plan</button>
          </div>
          <p class="muted">Free: ${state.meta.plans.FREE.maxProducts} products, ${state.meta.plans.FREE.maxVariants} variants, ${state.meta.plans.FREE.analyticsDays}-day analytics.
          Growth: ${state.meta.plans.GROWTH.maxProducts} products, ${state.meta.plans.GROWTH.maxVariants} variants, ${state.meta.plans.GROWTH.analyticsDays}-day analytics.</p>
        </div>
        <div class="panel" style="margin-bottom:16px">
          <h3>Create product</h3>
          ${productForm("new")}
        </div>
        <div class="panel" style="margin-bottom:16px">
          <h3>Catalogue & inventory</h3>
          ${products.items
            .map(
              (p) => `<details style="margin-bottom:10px"><summary><strong>${esc(p.name)}</strong> ${p.onHold ? " · ON HOLD" : ""} · stock ${p.stock}</summary>
              ${productForm("edit-" + p.id, p)}
            </details>`
            )
            .join("") || "<p class='muted'>No products yet.</p>"}
        </div>
        <div class="panel" style="margin-bottom:16px">
          <h3>Product performance</h3>
          <table><tr><th>Product</th><th>Impr.</th><th>Views</th><th>Cart</th><th>Wish</th><th>Orders</th><th>Units</th><th>Revenue</th><th>Conv.</th><th>Stock</th></tr>
          ${analytics.products
            .map(
              (r) => `<tr><td>${esc(r.product.name)}</td><td>${r.impressions}</td><td>${r.detail_view}</td><td>${r.cart_add}</td><td>${r.wishlist_add}</td><td>${r.orders}</td><td>${r.unitsSold}</td><td>${inr(r.revenue)}</td><td>${r.conversionPct}%</td><td>${r.stock}${r.lowStock.length ? " · low" : ""}</td></tr>`
            )
            .join("")}
          </table>
          <h4>Inventory needing attention</h4>
          ${
            analytics.inventoryAttention.length
              ? analytics.inventoryAttention.map((r) => `<div>${esc(r.product.name)} — ${r.stock === 0 ? "out of stock" : r.lowStock.map((s) => s.sku + ":" + s.stock).join(", ")}</div>`).join("")
              : "<p class='muted'>No low-stock variants in this range.</p>"
          }
        </div>
        <div class="panel">
          <h3>Fulfilment</h3>
          <p class="muted">Order status mix: ${esc(JSON.stringify(analytics.statusBreakdown))}</p>
          ${orders.orders
            .map(
              (o) => `<div style="margin:10px 0;padding-top:8px;border-top:1px solid var(--line)">
              <div class="toolbar"><strong>Order ${esc(o.id.slice(-8))}</strong><span>${inr(o.total)} · ${esc(o.customerName)}</span></div>
              ${o.items
                .map(
                  (i) => `<div class="row">${esc(i.name)} × ${i.qty} · ${esc(i.fulfilment)}
                  <select data-ful="${o.id}|${i.id}">${["CONFIRMED", "PACKED", "SHIPPED", "DELIVERED", "CANCELLED"].map((s) => `<option ${i.fulfilment === s ? "selected" : ""}>${s}</option>`).join("")}</select>
                </div>`
                )
                .join("")}
            </div>`
            )
            .join("") || "<p class='muted'>No seller orders yet.</p>"}
        </div>
      </div>`;
      bindRange(() => renderSeller(app));
      drawLine(document.getElementById("revChart"), analytics.revenueTrend);
      drawLine(document.getElementById("intChart"), analytics.interestSeries.detail_view || [], "#b23a1a");
      document.getElementById("saveStore").onclick = async () => {
        try {
          await api("/api/seller/store", { method: "PATCH", body: { name: stName.value, description: stDesc.value } });
          toast("Store saved");
        } catch (e) {
          toast(e.message, "err");
        }
      };
      app.querySelectorAll("[data-plan]").forEach((b) => {
        b.onclick = async () => {
          try {
            const r = await api("/api/seller/plan", { method: "POST", body: { plan: b.dataset.plan } });
            state.user = r.user;
            toast(`Switched to ${b.dataset.plan}`);
            renderSeller(app);
          } catch (e) {
            toast(e.message, "err");
          }
        };
      });
      wireProductForm("new", null, app);
      products.items.forEach((p) => wireProductForm("edit-" + p.id, p, app));
      app.querySelectorAll("[data-ful]").forEach((sel) => {
        sel.onchange = async () => {
          const [oid, iid] = sel.dataset.ful.split("|");
          try {
            await api(`/api/seller/orders/${oid}/items/${iid}`, { method: "PATCH", body: { fulfilment: sel.value } });
            toast("Fulfilment updated");
            renderSeller(app);
          } catch (e) {
            toast(e.message, "err");
          }
        };
      });
    } catch (e) {
      app.innerHTML = `<div class="page notice err">${esc(e.message)}</div>`;
    }
  }

  function kpi(label, value) {
    return `<div class="kpi"><b>${esc(String(value))}</b><span>${esc(label)}</span></div>`;
  }

  function productForm(id, p) {
    const variants = p ? p.variants : [{ name: "Default", price: 0, stock: 0 }];
    const specs = p ? Object.entries(p.specs || {}).map(([k, v]) => `${k}: ${v}`).join("\n") : "Material: \nWarranty: ";
    return `<div data-form="${id}">
      <div class="field"><span>Name</span><input data-f="name" value="${esc(p?.name || "")}" /></div>
      <div class="field"><span>Category</span><select data-f="category">${(state.meta.categories || []).map((c) => `<option ${p?.category === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
      <div class="field"><span>Description</span><textarea data-f="desc">${esc(p?.description || "")}</textarea></div>
      <div class="field"><span>Image URLs (one per line)</span><textarea data-f="imgs">${esc((p?.images || []).join("\n"))}</textarea></div>
      <div class="field"><span>Specs (Key: value per line)</span><textarea data-f="specs">${esc(specs)}</textarea></div>
      <div class="field"><span>Variants JSON array (name, price, stock, sku optional)</span>
        <textarea data-f="vars">${esc(JSON.stringify(variants.map((v) => ({ id: v.id, sku: v.sku, name: v.name, price: v.price, stock: v.stock, attributes: v.attributes })), null, 2))}</textarea>
      </div>
      <button class="btn" data-save="${id}">${p ? "Save product" : "Create product"}</button>
    </div>`;
  }

  function parseSpecs(text) {
    const out = {};
    String(text || "")
      .split("\n")
      .forEach((line) => {
        const i = line.indexOf(":");
        if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      });
    return out;
  }

  function wireProductForm(id, existing, app) {
    const root = app.querySelector(`[data-form="${id}"]`);
    if (!root) return;
    root.querySelector("[data-save]").onclick = async () => {
      let variants;
      try {
        variants = JSON.parse(root.querySelector('[data-f="vars"]').value);
      } catch {
        return toast("Variants must be valid JSON", "err");
      }
      const body = {
        name: root.querySelector('[data-f="name"]').value,
        category: root.querySelector('[data-f="category"]').value,
        description: root.querySelector('[data-f="desc"]').value,
        images: root.querySelector('[data-f="imgs"]').value.split("\n").map((s) => s.trim()).filter(Boolean),
        specs: parseSpecs(root.querySelector('[data-f="specs"]').value),
        variants,
      };
      try {
        if (existing) await api(`/api/seller/products/${existing.id}`, { method: "PUT", body });
        else await api("/api/seller/products", { method: "POST", body });
        toast("Product saved");
        renderSeller(document.getElementById("app"));
      } catch (e) {
        toast(e.message, "err");
      }
    };
  }

  async function renderAdmin(app) {
    if (!needRole("ADMIN", "/auth/admin")) return;
    app.innerHTML = `<div class="page"><p>Loading admin workspace…</p></div>`;
    try {
      const q = `from=${state.rangeFrom}&to=${state.rangeTo}`;
      const [overview, users, products, ai] = await Promise.all([
        api(`/api/admin/overview?${q}`),
        api("/api/admin/users"),
        api("/api/admin/products"),
        api(`/api/admin/ai-usage?${q}`),
      ]);
      const t = overview.totals;
      app.innerHTML = `<div class="page">
        <div class="toolbar"><h2 style="margin:0">Administrator workspace</h2>${rangeControls()}</div>
        <div class="kpis">
          ${kpi("Customers", t.customers)}
          ${kpi("Sellers", t.sellers)}
          ${kpi("Active customers", t.activeCustomers)}
          ${kpi("Active sellers", t.activeSellers)}
          ${kpi("Held accounts", t.heldAccounts)}
          ${kpi("Held sellers", t.heldSellers)}
          ${kpi("Products", t.products)}
          ${kpi("Products on hold", t.productsOnHold)}
          ${kpi("Orders in range", t.orders)}
          ${kpi("Revenue in range", inr(t.revenue))}
        </div>
        <div class="split" style="margin:16px 0">
          <div class="panel"><h3>Sales / revenue trend</h3><canvas class="chart" id="aRev"></canvas></div>
          <div class="panel"><h3>Order activity</h3><canvas class="chart" id="aOrd"></canvas></div>
        </div>
        <div class="split" style="margin-bottom:16px">
          <div class="panel"><h3>Category comparison</h3><canvas class="chart" id="aCat"></canvas>
            <table>${overview.byCategory.map((c) => `<tr><td>${esc(c._id || "Unspecified")}</td><td>${inr(c.revenue)}</td><td>${c.units} units</td></tr>`).join("")}</table>
          </div>
          <div class="panel"><h3>Seller comparison</h3>
            <table>${overview.bySeller.map((s) => `<tr><td>${esc(s.name)}</td><td>${inr(s.revenue)}</td><td>${s.orders} purchase events</td></tr>`).join("")}</table>
          </div>
        </div>
        <div class="panel" style="margin-bottom:16px">
          <h3>Accounts</h3>
          <table><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th></th></tr>
          ${users.users
            .filter((u) => u.role !== "ADMIN")
            .map(
              (u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td><td>${esc(u.status)}${u.holdReason ? " · " + esc(u.holdReason) : ""}</td>
              <td>${u.status === "HELD" ? `<button class="btn alt" data-restore="${u.id}">Restore</button>` : `<button class="btn danger" data-hold="${u.id}">Hold</button>`}</td></tr>`
            )
            .join("")}
          </table>
        </div>
        <div class="panel" style="margin-bottom:16px">
          <h3>Marketplace catalogue</h3>
          <table><tr><th>Product</th><th>Seller</th><th>Hold</th><th></th></tr>
          ${products.items
            .map(
              (p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.storeName)}</td><td>${p.onHold ? "ON HOLD" : "Live"}${p.sellerStatus !== "ACTIVE" ? " · seller held" : ""}</td>
              <td>${p.onHold ? `<button class="btn alt" data-prest="${p.id}">Restore product</button>` : `<button class="btn danger" data-phold="${p.id}">Hold product</button>`}</td></tr>`
            )
            .join("")}
          </table>
        </div>
        <div class="panel">
          <h3>Gemini + Groq usage</h3>
          <div class="split">
            <div><p class="muted">Request counts by day</p><canvas class="chart" id="aiG"></canvas><p>Gemini</p><canvas class="chart" id="aiQ"></canvas><p>Groq</p></div>
            <div>
              <table><tr><th>Provider / model</th><th>Calls</th><th>Tokens</th></tr>
              ${ai.byModel.map((m) => `<tr><td>${esc(m._id.provider)} · ${esc(m._id.model)}</td><td>${m.count}</td><td>${m.tokens}</td></tr>`).join("")}
              </table>
              <h4>Recent requests</h4>
              <table><tr><th>When</th><th>Provider</th><th>OK</th><th>Tokens</th><th>ms</th><th>Error</th></tr>
              ${ai.recent.map((r) => `<tr><td>${new Date(r.createdAt).toLocaleString()}</td><td>${esc(r.provider)}<br/>${esc(r.model)}</td><td>${r.success ? "yes" : "no"} (${r.statusCode})</td><td>${r.totalTokens}</td><td>${r.latencyMs}</td><td>${esc(r.error || "")}</td></tr>`).join("")}
              </table>
            </div>
          </div>
        </div>
      </div>`;
      bindRange(() => renderAdmin(app));
      drawLine(document.getElementById("aRev"), overview.revenueTrend);
      drawLine(document.getElementById("aOrd"), overview.orderTrend, "#b23a1a");
      drawBars(document.getElementById("aCat"), overview.byCategory, "_id", "revenue");
      drawLine(document.getElementById("aiG"), ai.geminiTrend);
      drawLine(document.getElementById("aiQ"), ai.groqTrend, "#b23a1a");
      app.querySelectorAll("[data-hold]").forEach((b) => {
        b.onclick = async () => {
          const reason = prompt("Hold reason") || "Held by administrator";
          try {
            await api(`/api/admin/users/${b.dataset.hold}/hold`, { method: "POST", body: { reason } });
            renderAdmin(app);
          } catch (e) {
            toast(e.message, "err");
          }
        };
      });
      app.querySelectorAll("[data-restore]").forEach((b) => {
        b.onclick = async () => {
          try {
            await api(`/api/admin/users/${b.dataset.restore}/restore`, { method: "POST", body: {} });
            renderAdmin(app);
          } catch (e) {
            toast(e.message, "err");
          }
        };
      });
      app.querySelectorAll("[data-phold]").forEach((b) => {
        b.onclick = async () => {
          const reason = prompt("Hold reason") || "Held by administrator";
          try {
            await api(`/api/admin/products/${b.dataset.phold}/hold`, { method: "POST", body: { reason } });
            renderAdmin(app);
          } catch (e) {
            toast(e.message, "err");
          }
        };
      });
      app.querySelectorAll("[data-prest]").forEach((b) => {
        b.onclick = async () => {
          try {
            await api(`/api/admin/products/${b.dataset.prest}/restore`, { method: "POST", body: {} });
            renderAdmin(app);
          } catch (e) {
            toast(e.message, "err");
          }
        };
      });
    } catch (e) {
      app.innerHTML = `<div class="page notice err">${esc(e.message)}</div>`;
    }
  }

  async function sendAi() {
    const input = document.getElementById("aiInput");
    const text = input.value.trim();
    if (!text) return;
    const log = document.getElementById("aiLog");
    state.ai.push({ role: "user", content: text });
    log.innerHTML += `<div class="bubble user">${esc(text)}</div><div class="bubble bot" id="aiWait">Looking up the live catalogue…</div>`;
    input.value = "";
    log.scrollTop = log.scrollHeight;
    try {
      const r = await api("/api/ai/assistant", {
        method: "POST",
        body: { message: text, history: state.ai.slice(0, -1), provider: document.getElementById("aiProvider").value },
      });
      state.ai.push({ role: "assistant", content: r.reply });
      document.getElementById("aiWait")?.remove();
      const note = r.fallbackUsed ? " · fallback used" : "";
      log.innerHTML += `<div class="bubble bot">${esc(r.reply)}<div class="muted">${esc(r.provider)} · ${esc(r.model)} · ${r.latencyMs} ms${note}</div></div>`;
    } catch (e) {
      document.getElementById("aiWait")?.remove();
      log.innerHTML += `<div class="bubble bot">${esc(e.message)}</div>`;
    }
    log.scrollTop = log.scrollHeight;
  }

  boot();
})();
