// =========================================================
// MARKETHUB RIDER PWA: PICKUPS, 20% COMMISSION, STORE REMITTANCE CALCULATOR & TERMINATION
// =========================================================
import { supabaseClient, PLACEHOLDER_IMG } from './config.js';
import { escapeHtml, formatPeso, uploadCompressedImageToBucket, showToast } from './utils.js';

const RIDER_APP_COMMISSION_RATE = 0.20;
const DEFAULT_FREE_SHIP_RIDER_FARE = 40;

let currentRiderUser = null;
let currentRiderRecord = null;
let availablePickups = [];
let myActiveOrders = [];
let myCompletedOrders = [];
let sellerMap = {};
let riderPollTimer = null;
let pendingPodOrderId = null;
let deferredRiderInstallPrompt = null;

async function notifyUser(userId, title, message) {
  if (!supabaseClient || !userId) return;
  await supabaseClient.from('notifications').insert({
    user_id: userId,
    title,
    message,
    is_read: false
  }).catch(() => {});
}

async function notifyAllAdmins(title, message) {
  if (!supabaseClient) return;
  const { data: admins } = await supabaseClient
    .from('profiles')
    .select('id')
    .eq('role', 'admin');
  for (const adm of (admins || [])) {
    if (adm?.id) await notifyUser(adm.id, title, message);
  }
}

// =========================================================
// RIDER FARE, 20% COMMISSION & REMITTANCE HELPERS
// =========================================================
function getRiderGrossFare(o) {
  const notes = String(o?.delivery_notes || '');
  const m = notes.match(/\[Fair Rider Fare:\s*₱?([\d,]+\.?\d*)\]/i);
  if (m && m[1]) {
    const parsed = Number(m[1].replace(/,/g, ''));
    if (parsed > 0) return parsed;
  }
  const ship = Number(o?.shipping_fee || 0);
  return ship > 0 ? ship : DEFAULT_FREE_SHIP_RIDER_FARE;
}

function getRiderFareBreakdown(o) {
  const grossFare = getRiderGrossFare(o);
  const appCommission = Number((grossFare * RIDER_APP_COMMISSION_RATE).toFixed(2));
  const riderNet = Number((grossFare - appCommission).toFixed(2));
  return { grossFare, appCommission, riderNet };
}

function isOrderRemitted(o) {
  return String(o?.delivery_notes || '').includes('[RIDER_REMITTED]');
}

// =========================================================
// PWA INSTALL & SERVICE WORKER (MOBILE ONLY)
// =========================================================
function isMobilePhoneDevice() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}

function isRiderPwaInstalled() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true ||
    localStorage.getItem('markethub_rider_pwa_installed') === '1'
  );
}

function updateRiderInstallBtnVisibility() {
  const showInstall = isMobilePhoneDevice() && !isRiderPwaInstalled();

  document.getElementById('rider-install-btn')?.classList.toggle('hidden', !showInstall);
  document.getElementById('rider-quick-install-tile')?.classList.toggle('hidden', !showInstall);
  document.getElementById('rprof-install-menu-row')?.classList.toggle('hidden', !showInstall);
  document.getElementById('rider-quick-grid')?.classList.toggle('is-3col', !showInstall);
}

function initRiderPwa() {
  updateRiderInstallBtnVisibility();

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredRiderInstallPrompt = e;
    localStorage.removeItem('markethub_rider_pwa_installed');
    updateRiderInstallBtnVisibility();
  });

  window.addEventListener('appinstalled', () => {
    deferredRiderInstallPrompt = null;
    localStorage.setItem('markethub_rider_pwa_installed', '1');
    updateRiderInstallBtnVisibility();
    showToast('MarketHub Rider App installed!');
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then(r => r.update().catch(() => {})).catch(() => {});
  }
}

export function closeRiderPwaGuide() {
  document.getElementById('rider-pwa-guide-modal')?.classList.add('hidden');
}

export async function triggerRiderPwaInstall() {
  if (deferredRiderInstallPrompt) {
    deferredRiderInstallPrompt.prompt();
    const choice = await deferredRiderInstallPrompt.userChoice;
    deferredRiderInstallPrompt = null;
    if (choice?.outcome === 'accepted') {
      localStorage.setItem('markethub_rider_pwa_installed', '1');
      updateRiderInstallBtnVisibility();
    }
    return;
  }

  const body = document.getElementById('rider-pwa-guide-body');
  const modal = document.getElementById('rider-pwa-guide-modal');
  if (!body || !modal) return;

  const ua = navigator.userAgent || '';
  const isInAppBrowser = /FBAN|FBAV|Messenger|Instagram|TikTok/i.test(ua);
  const isIos = /iPhone|iPad|iPod/i.test(ua);

  if (isInAppBrowser) {
    body.innerHTML = `
      <div style="background:#fffbeb;border:1px solid #fde68a;padding:0.75rem;border-radius:8px;margin-bottom:0.65rem;color:#92400e;">
        You are currently using an <strong>in-app browser</strong> (Messenger / Facebook).
      </div>
      <ol style="padding-left:1.2rem;margin:0;display:flex;flex-direction:column;gap:0.45rem;">
        <li>Tap the <strong>⋯</strong> or <strong>⋮</strong> menu icon in the corner of your screen.</li>
        <li>Select <strong>"Open in Chrome"</strong> or <strong>"Open in Safari"</strong>.</li>
        <li>Once opened, tap the <strong>📲 Install App</strong> button at the top right.</li>
      </ol>
    `;
  } else if (isIos) {
    body.innerHTML = `
      <ol style="padding-left:1.2rem;margin:0;display:flex;flex-direction:column;gap:0.5rem;">
        <li>Tap the <strong>Share</strong> icon (<strong>⬆️</strong>) at the bottom of Safari.</li>
        <li>Scroll down and tap <strong>"Add to Home Screen"</strong>.</li>
        <li>Tap <strong>"Add"</strong> in the top right to install MarketHub Rider on your home screen.</li>
      </ol>
    `;
  } else {
    body.innerHTML = `
      <ol style="padding-left:1.2rem;margin:0;display:flex;flex-direction:column;gap:0.5rem;">
        <li>Tap the <strong>⋮</strong> (3-dots menu) in the top right of Chrome or Edge.</li>
        <li>Select <strong>"Install app"</strong> or <strong>"Add to Home screen"</strong>.</li>
        <li>Tap <strong>"Install"</strong> to add MarketHub Rider to your phone.</li>
      </ol>
    `;
  }

  modal.classList.remove('hidden');
}

// =========================================================
// AUTHENTICATION & RIDER SESSION
// =========================================================
export async function riderSignInWithGoogle() {
  if (!supabaseClient) return showToast('Supabase not configured.', 'error');
  const { error } = await supabaseClient.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: window.location.origin + window.location.pathname }
  });
  if (error) showToast(error.message, 'error');
}

let riderAuthMode = window.__riderAuthMode || 'signin';

function showRiderAuthMsg(text, type = 'error') {
  const box = document.getElementById('rider-auth-msg');
  if (!box) return;
  if (!text) {
    box.classList.add('hidden');
    box.textContent = '';
    return;
  }
  box.classList.remove('hidden');
  if (type === 'success') {
    box.style.cssText = 'padding:0.65rem 0.8rem;border-radius:8px;margin-bottom:0.8rem;font-size:0.81rem;line-height:1.4;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;';
  } else {
    box.style.cssText = 'padding:0.65rem 0.8rem;border-radius:8px;margin-bottom:0.8rem;font-size:0.81rem;line-height:1.4;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;';
  }
  box.textContent = text;
}

export function switchRiderAuthTab(mode) {
  riderAuthMode = mode;
  window.__riderAuthMode = mode;
  document.getElementById('rider-tab-signin')?.classList.toggle('active', mode === 'signin');
  document.getElementById('rider-tab-signup')?.classList.toggle('active', mode === 'signup');
  document.getElementById('rider-signup-name-wrap')?.classList.toggle('hidden', mode !== 'signup');
  const nameInp = document.getElementById('rider-signup-name');
  if (nameInp) nameInp.required = (mode === 'signup');
  const btn = document.getElementById('rider-auth-submit-btn');
  if (btn) btn.textContent = mode === 'signin' ? 'Sign In to Rider App' : 'Create Rider Account';
  showRiderAuthMsg('');
}

export async function riderHandleAuthSubmit(e) {
  e.preventDefault();
  if (!supabaseClient) return showRiderAuthMsg('Supabase is not configured.');
  const email = document.getElementById('rider-login-email')?.value.trim() || '';
  const password = document.getElementById('rider-login-pass')?.value || '';
  const fullName = document.getElementById('rider-signup-name')?.value.trim() || '';
  const btn = document.getElementById('rider-auth-submit-btn');
  if (btn) btn.disabled = true;
  showRiderAuthMsg('');

  const activeMode = window.__riderAuthMode || riderAuthMode;
  try {
    if (activeMode === 'signup') {
      const { data, error } = await supabaseClient.auth.signUp({
        email,
        password,
        options: { data: { full_name: fullName || email.split('@')[0] } }
      });
      if (error) throw error;

      if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        switchRiderAuthTab('signin');
        showRiderAuthMsg('This email is already registered in MarketHub. Please Sign In instead.');
        return;
      }

      if (data?.session && data?.user) {
        await supabaseClient.from('profiles').upsert({
          id: data.user.id,
          email,
          full_name: fullName || email.split('@')[0],
          role: 'buyer'
        });
        showToast('Account created! Now fill out your Rider Application.');
        await loadRiderSession();
      } else {
        switchRiderAuthTab('signin');
        showRiderAuthMsg('Account created! Please check your email inbox/spam to confirm your email, then Sign In.', 'success');
        showToast('Check your email to confirm, then Sign In.');
      }
    } else {
      const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await loadRiderSession();
    }
  } catch (err) {
    const msg = err?.message || 'Authentication failed.';
    showRiderAuthMsg(msg);
    showToast(msg, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function riderSignOut() {
  stopRiderPolling();
  if (supabaseClient) await supabaseClient.auth.signOut({ scope: 'local' }).catch(() => {});
  currentRiderUser = null;
  currentRiderRecord = null;
  updateRiderAuthView();
  showToast('Signed out.');
}

function updateRiderAuthView() {
  document.getElementById('rider-loading-card')?.classList.add('hidden');
  const loggedIn = !!currentRiderUser;
  document.getElementById('rider-auth-section')?.classList.toggle('hidden', loggedIn);

  if (!loggedIn) {
    document.getElementById('rider-apply-section')?.classList.add('hidden');
    document.getElementById('rider-dashboard-section')?.classList.add('hidden');
    document.getElementById('rider-bottom-nav')?.classList.add('hidden');
    return;
  }

  const displayName =
    currentRiderRecord?.full_name ||
    currentRiderUser.user_metadata?.full_name ||
    currentRiderUser.email?.split('@')[0] ||
    'Rider';

  const initial = displayName.charAt(0).toUpperCase();
  const vehicle = currentRiderRecord?.vehicle_type || 'Motorcycle';
  const plate = currentRiderRecord?.plate_number ? ` • ${currentRiderRecord.plate_number}` : '';
  const phone = currentRiderRecord?.phone || 'No phone';
  const area = currentRiderRecord?.service_area || 'All Areas';

  const setText = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };

  setText('rider-display-name', displayName);
  setText('rider-avatar-initial', initial);
  setText('rider-hero-vehicle', `${vehicle}${plate}`);
  setText('rprof-avatar-initial', initial);
  setText('rprof-name', displayName);
  setText('rprof-phone-vehicle', `${phone} • ${vehicle}${plate}`);
  setText('rprof-area', `Service Area: ${area}`);

  const status = String(currentRiderRecord?.status || '').toLowerCase();
  const isApproved = status === 'approved';

  document.getElementById('rider-dashboard-section')?.classList.toggle('hidden', !isApproved);
  document.getElementById('rider-bottom-nav')?.classList.toggle('hidden', !isApproved);
  document.getElementById('rider-apply-section')?.classList.toggle('hidden', isApproved);

  if (!isApproved) {
    renderRiderApplicationStatus();
  } else {
    renderOnlineToggleUI();
  }
  updateRiderInstallBtnVisibility();
}

function renderRiderApplicationStatus() {
  const banner = document.getElementById('rider-apply-banner');
  const form = document.getElementById('rider-apply-form');
  const btn = document.getElementById('apply-rider-submit-btn');
  if (!banner || !form) return;

  banner.classList.add('hidden');
  form.classList.remove('hidden');

  if (!currentRiderRecord) {
    const nameEl = document.getElementById('apply-rider-name');
    if (nameEl && !nameEl.value) {
      nameEl.value = currentRiderUser?.user_metadata?.full_name || '';
    }
    if (btn) btn.textContent = 'Submit Rider Application';
    return;
  }

  const st = String(currentRiderRecord.status || 'pending').toLowerCase();
  document.getElementById('apply-rider-name').value = currentRiderRecord.full_name || '';
  document.getElementById('apply-rider-phone').value = currentRiderRecord.phone || '';
  document.getElementById('apply-rider-vehicle').value = currentRiderRecord.vehicle_type || 'Motorcycle';
  document.getElementById('apply-rider-plate').value = currentRiderRecord.plate_number || '';
  document.getElementById('apply-rider-area').value = currentRiderRecord.service_area || '';

  if (st === 'pending') {
    banner.classList.remove('hidden');
    banner.style.cssText = 'padding:0.8rem;border-radius:8px;margin-bottom:0.9rem;font-size:0.82rem;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;';
    banner.innerHTML = '<strong>⏳ Application Under Review</strong><br/>Your MarketHub Rider application is awaiting Admin approval.';
    if (btn) btn.textContent = 'Update Pending Application';
  } else if (st === 'rejected') {
    banner.classList.remove('hidden');
    banner.style.cssText = 'padding:0.8rem;border-radius:8px;margin-bottom:0.9rem;font-size:0.82rem;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;';
    banner.innerHTML = '<strong>❌ Application Rejected</strong><br/>Please update your details and re-submit.';
    if (btn) btn.textContent = 'Re-submit Rider Application';
  } else if (st === 'suspended') {
    banner.classList.remove('hidden');
    banner.style.cssText = 'padding:0.8rem;border-radius:8px;margin-bottom:0.9rem;font-size:0.82rem;background:#fffbeb;border:1px solid #fde68a;color:#92400e;';
    banner.innerHTML = '<strong>⏸ Rider Account Suspended</strong><br/>Please contact the MarketHub Admin.';
    form.classList.add('hidden');
  } else if (st === 'termination_requested') {
    banner.classList.remove('hidden');
    banner.style.cssText = 'padding:0.8rem;border-radius:8px;margin-bottom:0.9rem;font-size:0.82rem;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;';
    banner.innerHTML = '<strong>⚠️ Account Termination Requested</strong><br/>Your request to terminate your Rider account has been sent to the Admin for final removal.';
    form.classList.add('hidden');
  }
}

export async function submitRiderApplication(e) {
  e.preventDefault();
  if (!supabaseClient || !currentRiderUser) return;

  const payload = {
    user_id: currentRiderUser.id,
    full_name: document.getElementById('apply-rider-name')?.value.trim() || '',
    phone: document.getElementById('apply-rider-phone')?.value.trim() || '',
    vehicle_type: document.getElementById('apply-rider-vehicle')?.value || 'Motorcycle',
    plate_number: document.getElementById('apply-rider-plate')?.value.trim() || '',
    service_area: document.getElementById('apply-rider-area')?.value.trim() || '',
    status: 'pending'
  };

  const { error } = await supabaseClient.from('riders').upsert(payload, { onConflict: 'user_id' });
  if (error) return showToast(error.message, 'error');

  showToast('Rider application submitted! Awaiting admin approval.');
  await loadRiderSession();
}

export async function requestRiderTermination() {
  if (!supabaseClient || !currentRiderUser || !currentRiderRecord) return;
  if (myActiveOrders.length > 0) {
    return showToast('Please complete all active deliveries before requesting account termination.', 'warning');
  }
  const unremitted = myCompletedOrders.filter(o => !isOrderRemitted(o));
  if (unremitted.length > 0) {
    return showToast('Please settle and mark all pending store remittances first.', 'warning');
  }
  if (!confirm('Are you sure you want to apply to terminate your MarketHub Rider account? You will no longer receive parcel pickups.')) {
    return;
  }

  const { error } = await supabaseClient
    .from('riders')
    .update({ status: 'termination_requested', is_online: false })
    .eq('user_id', currentRiderUser.id);

  if (error) return showToast(error.message || 'Could not submit termination request.', 'error');

  await notifyAllAdmins(
    'Rider Termination Request',
    `Rider ${currentRiderRecord.full_name || 'Rider'} (${currentRiderRecord.phone || ''}) applied to terminate their Rider account.`
  );

  showToast('Account termination request submitted to Admin.');
  await loadRiderSession();
}

function renderOnlineToggleUI() {
  const isOnline = currentRiderRecord?.is_online !== false;

  const topPill = document.getElementById('rider-online-toggle');
  if (topPill) {
    topPill.textContent = isOnline ? '🟢 Online' : '⚫ Offline';
    topPill.classList.toggle('is-online', isOnline);
  }

  const bottomBtn = document.getElementById('rider-bottom-online-btn');
  const bottomLabel = document.getElementById('rider-bottom-online-label');
  if (bottomBtn && bottomLabel) {
    bottomBtn.classList.toggle('is-offline', !isOnline);
    bottomLabel.textContent = isOnline ? 'Online — Ready for Pickups' : 'Offline — Tap to Go Online';
  }
}

export async function toggleRiderOnlineStatus() {
  if (!supabaseClient || !currentRiderRecord) return;
  const next = !(currentRiderRecord.is_online !== false);
  const { error } = await supabaseClient
    .from('riders')
    .update({ is_online: next })
    .eq('user_id', currentRiderUser.id);

  if (error) return showToast(error.message, 'error');
  currentRiderRecord.is_online = next;
  renderOnlineToggleUI();
  showToast(next ? 'You are now Online for pickups!' : 'You are now Offline.');
}

// =========================================================
// LOAD DASHBOARD, TABS & POLLING
// =========================================================
export async function loadRiderSession() {
  if (!supabaseClient) {
    updateRiderAuthView();
    return;
  }
  try {
    const { data: { session } } = await supabaseClient.auth.getSession();
    currentRiderUser = session?.user || null;

    if (currentRiderUser) {
      const { data: rRec } = await supabaseClient
        .from('riders')
        .select('*')
        .eq('user_id', currentRiderUser.id)
        .maybeSingle();
      currentRiderRecord = rRec || null;
    } else {
      currentRiderRecord = null;
    }

    updateRiderAuthView();
    if (currentRiderRecord?.status === 'approved') {
      await loadRiderDashboard();
      startRiderPolling();
    } else {
      stopRiderPolling();
    }
  } catch (err) {
    console.error('loadRiderSession error:', err);
    updateRiderAuthView();
  }
}

function startRiderPolling() {
  stopRiderPolling();
  riderPollTimer = setInterval(() => {
    if (!document.hidden && currentRiderUser && currentRiderRecord?.status === 'approved') {
      loadRiderDashboard();
    }
  }, 15000);
}

function stopRiderPolling() {
  if (riderPollTimer) {
    clearInterval(riderPollTimer);
    riderPollTimer = null;
  }
}

export function switchRiderTab(tab) {
  ['home', 'available', 'active', 'profile'].forEach(t => {
    document.getElementById(`rtab-${t}`)?.classList.toggle('hidden', t !== tab);
    document.getElementById(`rtab-btn-${t}`)?.classList.toggle('active', t === tab);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function toggleEarningsHistoryPanel() {
  const panel = document.getElementById('rtab-earnings');
  const chev = document.getElementById('rprof-history-chevron');
  if (!panel) return;
  const hidden = panel.classList.toggle('hidden');
  if (chev) chev.textContent = hidden ? '›' : '⌄';
}

export function openRiderEarningsHistory() {
  const panel = document.getElementById('rtab-earnings');
  const chev = document.getElementById('rprof-history-chevron');
  if (panel) panel.classList.remove('hidden');
  if (chev) chev.textContent = '⌄';
}

export async function loadRiderDashboard() {
  if (!supabaseClient || !currentRiderUser) return;

  const [{ data: sellers }, { data: avail }, { data: mine }] = await Promise.all([
    supabaseClient.from('sellers').select('user_id, shop_name, location, phone'),
    supabaseClient
      .from('orders')
      .select('*')
      .eq('delivery_mode', 'platform_rider')
      .eq('pickup_status', 'waiting_pickup')
      .neq('status', 'cancelled')
      .order('created_at', { ascending: false })
      .limit(40),
    supabaseClient
      .from('orders')
      .select('*')
      .eq('rider_id', currentRiderUser.id)
      .order('created_at', { ascending: false })
      .limit(50)
  ]);

  sellerMap = {};
  (sellers || []).forEach(s => { sellerMap[s.user_id] = s; });

  availablePickups = avail || [];
  const mineAll = mine || [];
  myActiveOrders = mineAll.filter(o => !['delivered', 'cancelled'].includes(o.status));
  myCompletedOrders = mineAll.filter(o => o.status === 'delivered');

  let totalGross = 0;
  let totalCommission = 0;
  let totalRiderNet = 0;
  myCompletedOrders.forEach(o => {
    const { grossFare, appCommission, riderNet } = getRiderFareBreakdown(o);
    totalGross += grossFare;
    totalCommission += appCommission;
    totalRiderNet += riderNet;
  });

  // Unremitted store remittance net total
  const unremittedOrders = myCompletedOrders.filter(o => !isOrderRemitted(o));
  let totalPendingRemit = 0;
  unremittedOrders.forEach(o => {
    const { grossFare } = getRiderFareBreakdown(o);
    if (o.payment_method === 'COD') {
      totalPendingRemit += (Number(o.total_amount || 0) - grossFare);
    } else {
      totalPendingRemit -= grossFare;
    }
  });

  const setText = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };

  setText('rkpi-available', availablePickups.length);
  setText('rkpi-active', myActiveOrders.length);
  setText('rkpi-completed', myCompletedOrders.length);
  setText('rkpi-earnings', formatPeso(totalRiderNet));
  setText('rprof-total-earned', formatPeso(totalRiderNet));
  setText('rprof-total-comm', formatPeso(totalCommission));
  setText('rprof-total-completed', myCompletedOrders.length);
  setText('rider-cod-total', formatPeso(Math.max(0, totalPendingRemit)));
  setText(
    'rider-banner-headline',
    availablePickups.length > 0
      ? `${availablePickups.length} Pickup${availablePickups.length > 1 ? 's' : ''} Waiting Nearby`
      : 'Ready for Parcel Pickups'
  );

  const availBadge = document.getElementById('rnav-badge-avail');
  if (availBadge) {
    availBadge.textContent = availablePickups.length;
    availBadge.classList.toggle('hidden', availablePickups.length <= 0);
  }
  const activeBadge = document.getElementById('rnav-badge-active');
  if (activeBadge) {
    activeBadge.textContent = myActiveOrders.length;
    activeBadge.classList.toggle('hidden', myActiveOrders.length <= 0);
  }

  renderHomePreviews();
  renderAvailablePickups();
  renderActiveDeliveries();
  renderStoreRemittanceCalculator();
  renderCompletedHistory();
}

function extractWeightLabel(o) {
  const notes = String(o?.delivery_notes || '');
  const m = notes.match(/\[Weight:\s*([^|\]]+)/i);
  if (m && m[1]) return m[1].trim();
  const items = Array.isArray(o?.items) ? o.items : [];
  const est = items.reduce((s, i) => s + (Math.max(0.1, Number(i?.weight_kg || 0.5)) * Number(i?.qty || 1)), 0);
  return `${est.toFixed(1)}kg`;
}

function getOrderThumbUrl(o) {
  const items = Array.isArray(o?.items) ? o.items : [];
  const firstImg = items.find(i => i?.image_url)?.image_url;
  return firstImg || PLACEHOLDER_IMG;
}

function buildPickupCardHtml(o) {
  const seller = sellerMap[o.seller_id] || {};
  const items = Array.isArray(o.items) ? o.items : [];
  const qtySum = items.reduce((s, i) => s + Number(i.qty || 1), 0);
  const thumbUrl = getOrderThumbUrl(o);
  const { grossFare, appCommission, riderNet } = getRiderFareBreakdown(o);
  const isFreeShipPromo = Number(o.shipping_fee || 0) === 0;

  return `
    <div class="rider-job-card is-pickup">
      <div class="rider-job-top">
        <div class="rider-job-head-left">
          <img src="${escapeHtml(thumbUrl)}" alt="Parcel" class="rider-item-thumb" loading="lazy" />
          <div style="min-width:0;">
            <div>
              <strong style="font-size:0.88rem;">#${escapeHtml(String(o.id).slice(0, 8).toUpperCase())}</strong>
              <span class="badge status-pending" style="margin-left:0.3rem;">PICKUP</span>
              ${isFreeShipPromo ? '<span class="badge ship-free" style="margin-left:0.25rem;">Protected Fare</span>' : ''}
            </div>
            <div style="font-size:0.73rem;color:var(--muted);margin-top:0.15rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${qtySum} item(s) • ⚖️ ${escapeHtml(extractWeightLabel(o))} • ${escapeHtml(o.shop_name || seller.shop_name || 'Seller')}
            </div>
          </div>
        </div>
        <div class="rider-fee-tag">
          <div class="rider-fee-amount">${formatPeso(riderNet)}</div>
          <div class="rider-fee-sub">Net (Gross ${formatPeso(grossFare)} − 20%)</div>
        </div>
      </div>

      <div class="rider-route-box">
        <div class="rider-route-point">
          <span class="rider-route-dot pickup">●</span>
          <strong>Pickup:</strong> ${escapeHtml(seller.location || o.shop_name || 'Seller Shop')}
        </div>
        <div class="rider-route-point">
          <span class="rider-route-dot dropoff">✓</span>
          <strong>Drop-off:</strong> ${escapeHtml(o.buyer_name)} — ${escapeHtml(o.delivery_address)}
        </div>
      </div>

      <div class="rider-job-meta-row">
        <span>${o.payment_method === 'COD' ? `💵 Collect COD: <strong>${formatPeso(o.total_amount)}</strong>` : '✅ Paid via QR (No COD)'}</span>
        <span style="font-size:0.71rem;color:var(--muted);">App Fee (20%): ${formatPeso(appCommission)}</span>
      </div>

      <div class="rider-job-actions">
        <button type="button" class="shop-cta" onclick="acceptPickupOrder('${escapeHtml(o.id)}')">✋ Accept Pickup</button>
      </div>
    </div>
  `;
}

function buildActiveCardHtml(o) {
  const seller = sellerMap[o.seller_id] || {};
  const isOut = o.status === 'out_for_delivery' || o.pickup_status === 'picked_up';
  const thumbUrl = getOrderThumbUrl(o);
  const { grossFare, riderNet } = getRiderFareBreakdown(o);

  return `
    <div class="rider-job-card">
      <div class="rider-job-top">
        <div class="rider-job-head-left">
          <img src="${escapeHtml(thumbUrl)}" alt="Parcel" class="rider-item-thumb" loading="lazy" />
          <div style="min-width:0;">
            <div>
              <strong style="font-size:0.88rem;">#${escapeHtml(String(o.id).slice(0, 8).toUpperCase())}</strong>
              <span class="badge status-${escapeHtml(o.status)}" style="margin-left:0.3rem;">${escapeHtml(String(o.status).replace(/_/g, ' '))}</span>
            </div>
            <div style="font-size:0.73rem;color:var(--muted);margin-top:0.15rem;">
              ⚖️ ${escapeHtml(extractWeightLabel(o))} • ${o.payment_method === 'COD'
                ? `💵 COD: <strong style="color:#b45309;">${formatPeso(o.total_amount)}</strong>`
                : '✅ Paid via QR'}
            </div>
          </div>
        </div>
        <div class="rider-fee-tag">
          <div class="rider-fee-amount">${formatPeso(riderNet)}</div>
          <div class="rider-fee-sub">Net (Gross ${formatPeso(grossFare)})</div>
        </div>
      </div>

      <div class="rider-route-box">
        <div class="rider-route-point">
          <span class="rider-route-dot pickup">●</span>
          <strong>Shop:</strong> ${escapeHtml(o.shop_name || seller.shop_name || 'Seller')}
          ${seller.phone ? `• <a href="tel:${escapeHtml(seller.phone)}" style="color:var(--primary-dark);font-weight:700;">${escapeHtml(seller.phone)}</a>` : ''}
          <div style="font-size:0.73rem;color:var(--muted);">${escapeHtml(seller.location || 'See shop info')}</div>
        </div>
        <div class="rider-route-point">
          <span class="rider-route-dot dropoff">✓</span>
          <strong>Buyer:</strong> ${escapeHtml(o.buyer_name)}
          ${o.buyer_phone ? `• <a href="tel:${escapeHtml(o.buyer_phone)}" style="color:var(--primary-dark);font-weight:700;">${escapeHtml(o.buyer_phone)}</a>` : ''}
          <div style="font-size:0.75rem;color:var(--text-secondary);">${escapeHtml(o.delivery_address)}</div>
        </div>
      </div>

      <div class="rider-job-actions">
        ${!isOut
          ? `<button type="button" class="shop-cta sm" onclick="markOrderOutForDelivery('${escapeHtml(o.id)}')">🛵 Picked Up &amp; Out for Delivery</button>`
          : `<button type="button" class="success-btn sm" onclick="triggerDeliveredWithPod('${escapeHtml(o.id)}', true)">📸 Photo &amp; Mark Delivered</button>
             <button type="button" class="secondary sm" onclick="triggerDeliveredWithPod('${escapeHtml(o.id)}', false)">✓ Delivered (No Photo)</button>`}
      </div>
    </div>
  `;
}

// =========================================================
// STORE REMITTANCE CALCULATOR (AUTO-DEDUCTS PAID RECEIPTS)
// =========================================================
function renderStoreRemittanceCalculator() {
  const box = document.getElementById('rider-remittance-list');
  if (!box) return;

  const pending = myCompletedOrders.filter(o => !isOrderRemitted(o));
  if (!pending.length) {
    box.innerHTML = `<div class="empty-state" style="padding:1.1rem;font-size:0.82rem;">✅ All delivered orders have been remitted to their stores!</div>`;
    return;
  }

  const byStore = {};
  pending.forEach(o => {
    const sid = o.seller_id || 'unknown';
    (byStore[sid] ||= []).push(o);
  });

  box.innerHTML = Object.entries(byStore).map(([sid, orders]) => {
    const seller = sellerMap[sid] || {};
    const shopName = orders[0]?.shop_name || seller.shop_name || 'Verified Store';

    let codCollected = 0;
    let storeGrossRiderFare = 0;
    let storeAppComm = 0;
    let storeRiderNet = 0;

    const linesHtml = orders.map(o => {
      const { grossFare, appCommission, riderNet } = getRiderFareBreakdown(o);
      storeGrossRiderFare += grossFare;
      storeAppComm += appCommission;
      storeRiderNet += riderNet;

      const isCod = o.payment_method === 'COD';
      const orderAmt = Number(o.total_amount || 0);
      if (isCod) codCollected += orderAmt;

      const netStoreDelta = isCod ? (orderAmt - grossFare) : -grossFare;

      return `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:0.42rem 0;border-bottom:1px dashed #e2e8f0;font-size:0.78rem;gap:0.5rem;">
          <div>
            <strong>#${escapeHtml(String(o.id).slice(0, 8).toUpperCase())}</strong>
            <span class="badge ${isCod ? 'status-pending' : 'status-delivered'}" style="font-size:0.62rem;margin-left:0.25rem;">
              ${isCod ? 'COD' : 'PAID TO STORE'}
            </span>
            <div style="font-size:0.7rem;color:var(--muted);">
              ${isCod ? `Collected ${formatPeso(orderAmt)} − Fare ${formatPeso(grossFare)}` : `Paid Online • Auto-deduct Fare −${formatPeso(grossFare)}`}
            </div>
          </div>
          <strong style="color:${netStoreDelta >= 0 ? 'var(--text)' : '#15803d'};white-space:nowrap;">
            ${netStoreDelta >= 0 ? formatPeso(netStoreDelta) : `−${formatPeso(Math.abs(netStoreDelta))}`}
          </strong>
        </div>
      `;
    }).join('');

    const netToRemit = codCollected - storeGrossRiderFare;
    const safeRemitDue = Math.max(0, netToRemit);

    return `
      <div style="border:1.5px solid #bbf7d0;background:#ffffff;border-radius:12px;padding:0.9rem;margin-bottom:0.8rem;">
        <div class="row-between" style="margin-bottom:0.45rem;">
          <strong style="font-size:0.9rem;color:var(--primary-deep);">🏪 ${escapeHtml(shopName)}</strong>
          <span class="badge seller">${orders.length} receipt${orders.length > 1 ? 's' : ''}</span>
        </div>

        <div style="margin-bottom:0.55rem;">${linesHtml}</div>

        <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:8px;padding:0.65rem;font-size:0.79rem;line-height:1.5;">
          <div class="row-between"><span>COD Cash Collected:</span><strong>${formatPeso(codCollected)}</strong></div>
          <div class="row-between"><span>Less Total Rider Fare (incl. Free Ship):</span><strong style="color:#15803d;">−${formatPeso(storeGrossRiderFare)}</strong></div>
          <div class="row-between" style="border-top:1px dashed #86efac;margin-top:0.3rem;padding-top:0.3rem;font-size:0.88rem;">
            <strong>${netToRemit >= 0 ? '💵 Net Amount to Pay Store:' : '💰 Store Owes Rider:'}</strong>
            <strong style="color:#ea580c;font-size:0.98rem;">${formatPeso(Math.abs(netToRemit))}</strong>
          </div>
          <div style="font-size:0.71rem;color:var(--text-secondary);margin-top:0.25rem;">
            Your Take-Home (80%): <strong>${formatPeso(storeRiderNet)}</strong> • App 20% Commission: <strong>${formatPeso(storeAppComm)}</strong>
          </div>
        </div>

        ${netToRemit > 0 ? `
          <div style="margin-top:0.55rem;display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
            <input type="number" step="0.01" min="0" placeholder="Cash given ₱" oninput="calcRemitChange('${escapeHtml(sid)}', ${safeRemitDue}, this.value)" style="flex:1;min-width:110px;padding:0.35rem 0.55rem;font-size:0.8rem;" />
            <span id="remit-change-${escapeHtml(sid)}" style="font-size:0.76rem;font-weight:700;color:var(--primary-dark);">Change: ₱0.00</span>
          </div>
        ` : ''}

        <button type="button" class="shop-cta sm" style="width:100%;margin-top:0.6rem;" onclick="markStoreRemitted('${escapeHtml(sid)}')">
          ✓ Mark Remitted to ${escapeHtml(shopName)}
        </button>
      </div>
    `;
  }).join('');
}

export function calcRemitChange(sellerId, dueAmount, cashGivenRaw) {
  const el = document.getElementById(`remit-change-${sellerId}`);
  if (!el) return;
  const cash = Number(cashGivenRaw || 0);
  const diff = cash - Number(dueAmount || 0);
  if (!cashGivenRaw) {
    el.textContent = 'Change: ₱0.00';
    el.style.color = 'var(--primary-dark)';
  } else if (diff >= 0) {
    el.textContent = `Change: ${formatPeso(diff)}`;
    el.style.color = '#15803d';
  } else {
    el.textContent = `Short: ${formatPeso(Math.abs(diff))}`;
    el.style.color = 'var(--danger)';
  }
}

export async function markStoreRemitted(sellerId) {
  if (!supabaseClient || !currentRiderUser) return;
  const targetOrders = myCompletedOrders.filter(
    o => String(o.seller_id) === String(sellerId) && !isOrderRemitted(o)
  );
  if (!targetOrders.length) return;

  const shopName = targetOrders[0]?.shop_name || 'this store';
  if (!confirm(`Confirm you have remitted the balance to ${shopName}? These ${targetOrders.length} receipt(s) will be cleared from your pending remit list.`)) {
    return;
  }

  for (const o of targetOrders) {
    const prevNotes = String(o.delivery_notes || '').trim();
    const nextNotes = `${prevNotes} [RIDER_REMITTED]`.trim();
    const { error } = await supabaseClient
      .from('orders')
      .update({ delivery_notes: nextNotes })
      .eq('id', o.id)
      .eq('rider_id', currentRiderUser.id);
    if (error) return showToast(error.message, 'error');
  }

  showToast(`Remittance settled for ${shopName}!`);
  await loadRiderDashboard();
}

function renderHomePreviews() {
  const ongoingBox = document.getElementById('rider-home-ongoing-preview');
  const pickupsBox = document.getElementById('rider-home-pickups-preview');

  if (ongoingBox) {
    ongoingBox.innerHTML = myActiveOrders.length
      ? myActiveOrders.slice(0, 2).map(buildActiveCardHtml).join('')
      : `<div class="empty-state" style="padding:1.2rem 1rem;margin-bottom:0.75rem;">No ongoing deliveries right now.</div>`;
  }

  if (pickupsBox) {
    pickupsBox.innerHTML = availablePickups.length
      ? availablePickups.slice(0, 2).map(buildPickupCardHtml).join('')
      : `<div class="empty-state" style="padding:1.2rem 1rem;margin-bottom:0.75rem;">No parcel pickup requests right now.</div>`;
  }
}

function renderAvailablePickups() {
  const box = document.getElementById('rider-available-list');
  if (!box) return;

  if (!availablePickups.length) {
    box.innerHTML = `<div class="empty-state">No parcel pickup requests right now. Tap Refresh to check again!</div>`;
    return;
  }

  box.innerHTML = availablePickups.map(buildPickupCardHtml).join('');
}

function renderActiveDeliveries() {
  const box = document.getElementById('rider-active-list');
  if (!box) return;

  if (!myActiveOrders.length) {
    box.innerHTML = `<div class="empty-state">You have no active deliveries. Accept a parcel in Pickups!</div>`;
    return;
  }

  box.innerHTML = myActiveOrders.map(buildActiveCardHtml).join('');
}

function renderCompletedHistory() {
  const box = document.getElementById('rider-earnings-list');
  if (!box) return;

  if (!myCompletedOrders.length) {
    box.innerHTML = `<div class="empty-state" style="padding:1.25rem;">No completed deliveries yet.</div>`;
    return;
  }

  box.innerHTML = myCompletedOrders.map(o => {
    const { grossFare, appCommission, riderNet } = getRiderFareBreakdown(o);
    const remitted = isOrderRemitted(o);
    return `
      <div style="border-bottom:1px solid var(--border);padding:0.7rem 0;display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;">
        <div>
          <strong style="font-size:0.84rem;">#${escapeHtml(String(o.id).slice(0, 8).toUpperCase())}</strong>
          ${remitted ? '<span class="badge status-delivered" style="font-size:0.62rem;margin-left:0.25rem;">Remitted</span>' : '<span class="badge status-pending" style="font-size:0.62rem;margin-left:0.25rem;">To Remit</span>'}
          • <span style="font-size:0.8rem;">${escapeHtml(o.shop_name)} → ${escapeHtml(o.buyer_name)}</span>
          <div style="font-size:0.72rem;color:var(--muted);">${new Date(o.created_at).toLocaleString()} • ${escapeHtml(o.payment_method)} • Gross ${formatPeso(grossFare)} − 20% (${formatPeso(appCommission)})</div>
        </div>
        <div style="text-align:right;">
          <strong style="color:var(--primary-dark);">+${formatPeso(riderNet)}</strong>
          ${o.proof_of_delivery_url ? `<div style="font-size:0.72rem;"><a href="${escapeHtml(o.proof_of_delivery_url)}" target="_blank">📸 View POD</a></div>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

// =========================================================
// RIDER ACTIONS (ACCEPT, OUT FOR DELIVERY, DELIVERED + POD)
// =========================================================
export async function acceptPickupOrder(orderId) {
  if (!supabaseClient || !currentRiderUser || !currentRiderRecord) return;

  const { data: updated, error } = await supabaseClient
    .from('orders')
    .update({
      rider_id: currentRiderUser.id,
      rider_name: currentRiderRecord.full_name,
      rider_phone: currentRiderRecord.phone,
      pickup_status: 'assigned',
      status: 'shipped'
    })
    .eq('id', orderId)
    .eq('pickup_status', 'waiting_pickup')
    .select();

  if (error) return showToast(error.message, 'error');
  if (!updated || !updated.length) {
    showToast('Sorry, another rider already claimed this pickup.', 'warning');
    await loadRiderDashboard();
    return;
  }

  const ord = updated[0];
  const code = String(orderId).slice(0, 8).toUpperCase();
  await notifyUser(ord.seller_id, 'Rider Assigned for Pickup!', `Rider ${currentRiderRecord.full_name} (${currentRiderRecord.phone}) accepted pickup for Order #${code}.`);
  await notifyUser(ord.buyer_id, 'Rider Assigned to Your Order', `Rider ${currentRiderRecord.full_name} will pick up your Order #${code} from ${ord.shop_name}.`);

  showToast('Pickup accepted! Check "Deliveries" tab.');
  switchRiderTab('active');
  await loadRiderDashboard();
}

export async function markOrderOutForDelivery(orderId) {
  if (!supabaseClient || !currentRiderUser) return;
  const ord = myActiveOrders.find(o => String(o.id) === String(orderId));
  const { error } = await supabaseClient
    .from('orders')
    .update({
      pickup_status: 'picked_up',
      status: 'out_for_delivery'
    })
    .eq('id', orderId)
    .eq('rider_id', currentRiderUser.id);

  if (error) return showToast(error.message, 'error');

  if (ord) {
    const code = String(orderId).slice(0, 8).toUpperCase();
    await notifyUser(ord.buyer_id, 'Parcel Out for Delivery!', `Rider ${currentRiderRecord?.full_name || 'your rider'} is on the way with Order #${code}!`);
    await notifyUser(ord.seller_id, 'Parcel Picked Up by Rider', `Order #${code} has been picked up and is now Out for Delivery.`);
  }

  showToast('Marked as Picked Up & Out for Delivery!');
  await loadRiderDashboard();
}

export async function triggerDeliveredWithPod(orderId, withPhoto = true) {
  if (withPhoto) {
    pendingPodOrderId = orderId;
    const inp = document.getElementById('pod-file-input');
    if (inp) {
      inp.value = '';
      inp.click();
    }
    return;
  }

  if (!confirm('Confirm that this parcel has been delivered and any COD payment collected?')) return;
  await completeDelivery(orderId, null);
}

export async function handlePodFileSelected(event) {
  const file = event.target.files?.[0];
  const orderId = pendingPodOrderId;
  pendingPodOrderId = null;
  if (!file || !orderId) return;

  try {
    showToast('Uploading Proof of Delivery photo...', 'success');
    const podUrl = await uploadCompressedImageToBucket(file, `pod/${currentRiderUser.id}`, 900, 0.78);
    await completeDelivery(orderId, podUrl);
  } catch (err) {
    showToast(err.message || 'Failed to upload proof of delivery.', 'error');
  }
}

async function completeDelivery(orderId, podUrl) {
  if (!supabaseClient || !currentRiderUser) return;
  const ord = myActiveOrders.find(o => String(o.id) === String(orderId));

  const updates = {
    status: 'delivered',
    pickup_status: 'delivered',
    payment_status: 'paid'
  };
  if (podUrl) updates.proof_of_delivery_url = podUrl;

  const { error } = await supabaseClient
    .from('orders')
    .update(updates)
    .eq('id', orderId)
    .eq('rider_id', currentRiderUser.id);

  if (error) return showToast(error.message, 'error');

  if (ord) {
    const code = String(orderId).slice(0, 8).toUpperCase();
    await notifyUser(ord.buyer_id, 'Order Delivered — Rate Your Item', `Your Order #${code} has been delivered by ${currentRiderRecord?.full_name || 'your rider'}!`);
    await notifyUser(ord.seller_id, 'Order Delivered by Rider', `Order #${code} was successfully delivered to ${ord.buyer_name}.`);
  }

  showToast('Delivery completed! Net fare (80%) added to your earnings.');
  await loadRiderDashboard();
}

window.__riderSubmit = riderHandleAuthSubmit;
Object.assign(window, {
  triggerRiderPwaInstall,
  closeRiderPwaGuide,
  riderSignInWithGoogle,
  switchRiderAuthTab,
  riderHandleAuthSubmit,
  riderSignOut,
  submitRiderApplication,
  requestRiderTermination,
  toggleRiderOnlineStatus,
  switchRiderTab,
  toggleEarningsHistoryPanel,
  openRiderEarningsHistory,
  loadRiderDashboard,
  calcRemitChange,
  markStoreRemitted,
  acceptPickupOrder,
  markOrderOutForDelivery,
  triggerDeliveredWithPod,
  handlePodFileSelected
});

initRiderPwa();
loadRiderSession();
