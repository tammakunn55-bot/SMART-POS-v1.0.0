// ระบบรายงานยอดขายและข้อมูลสรุปของร้าน
export function createReportsFeature({ $, esc, money, todayKey, state, queueList, saveState, getSupabase, isVisible }) {
  const historyPageSize = 50;
  const historySelect = 'id,bill_number,total,subtotal,discount_amount,payment_method,created_at,status,customer_id,bill_items(id,product_id,variant_id,fraction_id,item_name,quantity,unit_price,returned_quantity)';
  let historyCursor = null;
  let historyHasMore = false;
  let reportRequest = 0;

  const reportRange = () => ({ from: todayKey(new Date(Date.now() - 13 * 86400000)), to: todayKey() });
  const zeroDay = date => ({ date, bills:0, sales:0, cash_sales:0, transfer_sales:0, credit_sales:0, returns:0, cash_returns:0, transfer_returns:0, cash_in:0, cash_out:0 });

  function refreshIfVisible() {
    if (isVisible()) renderReports().catch(error => console.warn('[SMART-POS] report refresh:', error.message || error));
  }

  function renderHistory() {
    const history = state.salesHistory;
    $('sales-history').innerHTML = history.length ? history.map(bill => `<tr><td>${esc(bill.bill_number)}<div class="muted">${new Date(bill.created_at).toLocaleString('th-TH')}</div></td><td>${money(bill.total)}</td><td>${esc(bill.payment_method)}</td><td>${esc(bill.status)}</td><td><button class="btn small" data-return-bill="${esc(bill.id)}" ${Date.now() - new Date(bill.created_at) > 3 * 86400000 || bill.status === 'REFUNDED' || !(bill.bill_items || []).some(item => item.id && Number(item.returned_quantity || 0) < Number(item.quantity || 0)) ? 'disabled' : ''}>คืนสินค้า</button></td></tr>`).join('') : '<tr><td colspan="5" class="empty">ยังไม่มีประวัติบิลที่บันทึกในเครื่องนี้</td></tr>';
    $('history-more').classList.toggle('hidden', !historyHasMore || !navigator.onLine);
  }

  async function applyFirstHistoryPage(rows) {
    const pendingReturnIds = new Set((await queueList()).filter(operation => operation.type === 'return').map(operation => operation.args.p_bill_id));
    const localById = new Map(state.salesHistory.map(row => [row.id, row]));
    state.salesHistory = rows.map(remote => {
      const local = localById.get(remote.id);
      return pendingReturnIds.has(remote.id) && local ? { ...remote, bill_items:local.bill_items } : remote;
    });
    historyCursor = rows.length ? rows[rows.length - 1].created_at : null;
    historyHasMore = rows.length === historyPageSize;
    await saveState({ salesHistory:true, meta:false });
  }

  async function loadMoreHistory() {
    if (!historyCursor || !navigator.onLine) return;
    const client = await getSupabase();
    const { data, error } = await client.from('bills').select(historySelect).order('created_at', { ascending:false }).lt('created_at', historyCursor).limit(historyPageSize);
    if (error) throw error;
    const known = new Set(state.salesHistory.map(row => row.id));
    const fresh = (data || []).filter(row => !known.has(row.id));
    state.salesHistory.push(...fresh);
    historyCursor = data?.length ? data[data.length - 1].created_at : historyCursor;
    historyHasMore = (data || []).length === historyPageSize;
    await saveState({ salesHistory:fresh, meta:false });
    renderHistory();
  }

  async function renderReports() {
    const requestId = ++reportRequest;
    const { from, to } = reportRange();
    const pendingBills = state.bills.filter(bill => bill.syncStatus === 'pending');
    const pendingCash = state.cashEntries.filter(entry => entry.syncStatus === 'pending');
    const refs = [...pendingBills.map(bill => bill.billNumber), ...state.pendingReturns.map(item => item.returnRef), ...pendingCash.map(entry => entry.operationRef)].filter(Boolean);
    let days = state.reportCache?.days || [];
    let fetchedAt = state.reportCache?.fetchedAt || null;
    let knownRefs = new Set();
    let fresh = false;
    if (navigator.onLine) {
      try {
        const client = await getSupabase();
        const [summary, history] = await Promise.all([
          client.rpc('report_summary', { p_from:from, p_to:to, p_check_refs:refs }),
          client.from('bills').select(historySelect).order('created_at', { ascending:false }).limit(historyPageSize)
        ]);
        if (summary.error) throw summary.error;
        days = summary.data?.days || [];
        knownRefs = new Set(summary.data?.known_refs || []);
        fetchedAt = Date.now(); fresh = true;
        state.reportCache = { from, to, days, fetchedAt };
        if (history.error) console.warn('[SMART-POS] bill history unavailable:', history.error.message || history.error);
        else await applyFirstHistoryPage(history.data || []);
        await saveState();
      } catch (error) { console.warn('[SMART-POS] report uses saved data:', error.message || error); }
    }
    if (requestId !== reportRequest) return;

    const byDate = new Map(days.map(day => [day.date, { ...zeroDay(day.date), ...day }]));
    if (!byDate.has(to)) byDate.set(to, zeroDay(to));
    const bump = (date, patch) => {
      const row = byDate.get(date);
      if (row) for (const [key, value] of Object.entries(patch)) row[key] = Number(row[key] || 0) + Number(value || 0);
    };
    for (const bill of pendingBills) if (!knownRefs.has(bill.billNumber)) {
      const total = Number(bill.total || 0);
      bump(todayKey(new Date(bill.createdAt)), { bills:1, sales:total, cash_sales:bill.method === 'CASH' ? total : 0, transfer_sales:bill.method === 'TRANSFER' ? total : 0, credit_sales:bill.method === 'CREDIT' ? total : 0, cash_in:bill.method === 'CASH' ? total : 0 });
    }
    for (const item of state.pendingReturns) if (!knownRefs.has(item.returnRef)) {
      const total = Number(item.total || 0);
      bump(item.createdAt ? todayKey(new Date(item.createdAt)) : to, { returns:total, cash_returns:item.method === 'CASH' ? total : 0, transfer_returns:item.method === 'TRANSFER' ? total : 0, cash_out:item.method === 'CASH' ? total : 0 });
    }
    for (const entry of pendingCash) if (!knownRefs.has(entry.operationRef)) {
      bump(entry.createdAt ? todayKey(new Date(entry.createdAt)) : to, { cash_in:Number(entry.income || 0), cash_out:Number(entry.expense || 0) });
    }

    const today = byDate.get(to);
    $('report-sales').textContent = money(today.sales - today.returns);
    $('report-bills').textContent = String(today.bills);
    $('report-cash').textContent = money(today.cash_sales - today.cash_returns);
    $('report-transfer').textContent = money(today.transfer_sales - today.transfer_returns);
    $('cash-in').textContent = money(today.cash_in);
    $('cash-out').textContent = money(today.cash_out);
    $('cash-net').textContent = money(today.cash_in - today.cash_out);
    $('report-source').textContent = fresh ? 'ข้อมูลล่าสุดจากเซิร์ฟเวอร์' : fetchedAt ? `ข้อมูลที่บันทึกไว้ ${new Date(fetchedAt).toLocaleString('th-TH')}` : 'ต้องออนไลน์เพื่อดูรายงาน';
    $('daily-summary').innerHTML = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).map(day => `<tr><td>${esc(day.date)}</td><td>${day.bills}</td><td>${money(day.sales - day.returns)}</td><td>${money(day.cash_in - day.cash_out)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">ยังไม่มีข้อมูล</td></tr>';
    renderHistory();
  }

  return { renderReports, renderHistory, loadMoreHistory, refreshIfVisible };
}
