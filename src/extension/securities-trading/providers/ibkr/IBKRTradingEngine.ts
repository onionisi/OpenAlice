/**
 * IBKR (Interactive Brokers) Trading Engine
 *
 * IBKR implementation of ISecuritiesTradingEngine using @stoqey/ib (IBApiNext)
 * Connects to TWS or IB Gateway via the IB API socket protocol.
 *
 * Default configuration targets IB Gateway paper trading (port 4002).
 * For TWS paper trading, use port 7497.
 */

import {
  IBApiNext,
  Contract,
  Order,
  SecType,
  OrderType,
  OrderAction,
  ConnectionState,
  TimeInForce,
} from '@stoqey/ib';
import { firstValueFrom, take, timeout, lastValueFrom, toArray } from 'rxjs';
import type {
  ISecuritiesTradingEngine,
  SecOrderRequest,
  SecOrderResult,
  SecOrder,
  SecHolding,
  SecAccountInfo,
  MarketClock,
} from '../../interfaces.js';

export interface IBKRTradingEngineConfig {
  host: string;
  port: number;
  clientId: number;
  allowedSymbols: string[];
}

// Account summary tags we request
const ACCOUNT_TAGS = [
  'NetLiquidation',
  'TotalCashValue',
  'GrossPositionValue',
  'BuyingPower',
  'UnrealizedPnL',
  'RealizedPnL',
].join(',');

export class IBKRTradingEngine implements ISecuritiesTradingEngine {
  private readonly config: IBKRTradingEngineConfig;
  private ib!: IBApiNext;
  private accountId = '';

  constructor(config: IBKRTradingEngineConfig) {
    this.config = config;
  }

  /**
   * Connect to TWS/IB Gateway and resolve the managed account.
   */
  async init(): Promise<void> {
    this.ib = new IBApiNext({
      host: this.config.host,
      port: this.config.port,
      reconnectInterval: 5000,
    });

    this.ib.connect(this.config.clientId);

    // Wait until connected (timeout 15s)
    await firstValueFrom(
      this.ib.connectionState.pipe(
        timeout(15_000),
      ),
    ).then((state) => {
      if (state !== ConnectionState.Connected) {
        // Keep waiting — auto-reconnect will handle it
      }
    });

    // Resolve account id
    const accounts = await this.ib.getManagedAccounts();
    if (accounts.length === 0) {
      throw new Error('IBKR: no managed accounts found');
    }
    this.accountId = accounts[0];

    console.log(
      `IBKR: connected (host=${this.config.host}:${this.config.port}, account=${this.accountId}, symbols=${this.config.allowedSymbols.length})`,
    );
  }

  /**
   * Disconnect from TWS/IB Gateway.
   */
  async close(): Promise<void> {
    this.ib.disconnect();
  }

  /**
   * Place a stock order via IBKR.
   * Supports market, limit, stop, and stop-limit order types.
   */
  async placeOrder(req: SecOrderRequest): Promise<SecOrderResult> {
    try {
      const contract: Contract = {
        symbol: req.symbol,
        exchange: 'SMART',
        currency: 'USD',
        secType: SecType.STK,
      };

      const order: Order = {
        action: req.side === 'buy' ? OrderAction.BUY : OrderAction.SELL,
        totalQuantity: req.qty ?? 0,
        account: this.accountId,
        transmit: true,
        tif: this.mapTimeInForce(req.timeInForce),
        outsideRth: req.extendedHours ?? false,
        orderType: this.mapOrderType(req.type),
      };

      if (req.price != null) {
        order.lmtPrice = req.price;
      }
      if (req.stopPrice != null) {
        order.auxPrice = req.stopPrice;
      }

      const orderId = await this.ib.placeNewOrder(contract, order);

      return {
        success: true,
        orderId: String(orderId),
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Get current portfolio positions from IBKR.
   * Returns holdings filtered by allowedSymbols.
   */
  async getPortfolio(): Promise<SecHolding[]> {
    const update = await this.collectObservable(() => this.ib.getPositions());

    const holdings: SecHolding[] = [];

    if (update?.all) {
      for (const [, positions] of update.all) {
        for (const pos of positions) {
          if (!pos.contract?.symbol) continue;
          if (pos.contract.secType !== SecType.STK) continue;

          const symbol = pos.contract.symbol;
          if (this.config.allowedSymbols.length > 0 && !this.config.allowedSymbols.includes(symbol)) continue;

          const qty = pos.pos ?? 0;
          const avgCost = pos.avgCost ?? 0;
          // avgCost from IB is per-share cost including commissions
          const costBasis = Math.abs(qty) * avgCost;

          holdings.push({
            symbol,
            side: qty >= 0 ? 'long' : 'short',
            qty: Math.abs(qty),
            avgEntryPrice: avgCost,
            currentPrice: 0, // IB positions don't include current price; filled below if needed
            marketValue: 0,
            unrealizedPnL: 0,
            unrealizedPnLPercent: 0,
            costBasis,
          });
        }
      }
    }

    // Enrich with market prices via account updates
    if (holdings.length > 0) {
      try {
        const acctUpdate = await this.collectObservable(
          () => this.ib.getAccountUpdates(this.accountId),
        );
        // acctUpdate.all is an AccountUpdate; its portfolio maps accountId -> Position[]
        const portfolioEntries = acctUpdate?.all?.portfolio?.get(this.accountId);
        if (portfolioEntries) {
          for (const holding of holdings) {
            for (const entry of portfolioEntries) {
              if (entry.contract?.symbol === holding.symbol) {
                holding.currentPrice = entry.marketPrice ?? 0;
                holding.marketValue = entry.marketValue ?? 0;
                holding.unrealizedPnL = entry.unrealizedPNL ?? 0;
                holding.unrealizedPnLPercent = holding.costBasis > 0
                  ? (holding.unrealizedPnL / holding.costBasis) * 100
                  : 0;
                break;
              }
            }
          }
        }
      } catch {
        // Market price enrichment is best-effort
      }
    }

    return holdings;
  }

  /**
   * Get all open orders from IBKR.
   */
  async getOrders(): Promise<SecOrder[]> {
    const openOrders = await this.ib.getAllOpenOrders();

    return openOrders
      .filter((o) => {
        const symbol = o.contract?.symbol;
        if (!symbol) return false;
        if (this.config.allowedSymbols.length > 0 && !this.config.allowedSymbols.includes(symbol)) return false;
        return o.contract?.secType === SecType.STK;
      })
      .map((o) => this.mapIBOrder(o));
  }

  /**
   * Get account summary (cash, equity, buying power, PnL).
   */
  async getAccount(): Promise<SecAccountInfo> {
    const update = await this.collectObservable(
      () => this.ib.getAccountSummary('All', ACCOUNT_TAGS),
    );

    let cash = 0;
    let equity = 0;
    let buyingPower = 0;
    let unrealizedPnL = 0;
    let realizedPnL = 0;
    let grossPositionValue = 0;

    if (update?.all) {
      const acctData = update.all.get(this.accountId);
      if (acctData) {
        for (const [tag, entry] of acctData) {
          const val = parseFloat((entry as { value?: string })?.value ?? '0');
          switch (tag) {
            case 'TotalCashValue':
              cash = val;
              break;
            case 'NetLiquidation':
              equity = val;
              break;
            case 'BuyingPower':
              buyingPower = val;
              break;
            case 'UnrealizedPnL':
              unrealizedPnL = val;
              break;
            case 'RealizedPnL':
              realizedPnL = val;
              break;
            case 'GrossPositionValue':
              grossPositionValue = val;
              break;
          }
        }
      }
    }

    return {
      cash,
      portfolioValue: grossPositionValue,
      equity,
      buyingPower,
      unrealizedPnL,
      realizedPnL,
    };
  }

  /**
   * Cancel an open order by orderId.
   */
  async cancelOrder(orderId: string): Promise<boolean> {
    try {
      this.ib.cancelOrder(Number(orderId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get market clock (US equities regular trading hours).
   *
   * IBKR API does not provide a market clock endpoint, so we derive
   * open/close from US Eastern time rules (NYSE: 9:30-16:00 ET).
   */
  async getMarketClock(): Promise<MarketClock> {
    const now = new Date();
    // Compute ET offset (handles DST)
    const etFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = etFormatter.formatToParts(now);
    const hour = parseInt(parts.find((p) => p.type === 'hour')!.value);
    const minute = parseInt(parts.find((p) => p.type === 'minute')!.value);
    const dayOfWeek = new Date(
      parseInt(parts.find((p) => p.type === 'year')!.value),
      parseInt(parts.find((p) => p.type === 'month')!.value) - 1,
      parseInt(parts.find((p) => p.type === 'day')!.value),
    ).getDay();

    const minuteOfDay = hour * 60 + minute;
    const marketOpen = 9 * 60 + 30; // 9:30 ET
    const marketClose = 16 * 60;    // 16:00 ET

    const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;
    const isOpen = isWeekday && minuteOfDay >= marketOpen && minuteOfDay < marketClose;

    // Compute next open/close in ET then convert back
    const todayET = `${parts.find((p) => p.type === 'year')!.value}-${parts.find((p) => p.type === 'month')!.value}-${parts.find((p) => p.type === 'day')!.value}`;
    const nextCloseET = new Date(`${todayET}T16:00:00-05:00`);
    const nextOpenET = new Date(`${todayET}T09:30:00-05:00`);

    // Adjust for next trading day if market closed or past close
    if (!isOpen || minuteOfDay >= marketClose) {
      let daysUntilOpen = 1;
      if (dayOfWeek === 5) daysUntilOpen = 3; // Fri -> Mon
      if (dayOfWeek === 6) daysUntilOpen = 2; // Sat -> Mon
      nextOpenET.setDate(nextOpenET.getDate() + daysUntilOpen);
      nextCloseET.setDate(nextCloseET.getDate() + daysUntilOpen);
    }

    return {
      isOpen,
      nextOpen: nextOpenET,
      nextClose: isOpen ? nextCloseET : new Date(nextCloseET.getTime()),
      timestamp: now,
    };
  }

  // ==================== Internal helpers ====================

  /**
   * Collect the first emission from an IB observable (with timeout).
   * Many IBApiNext methods return Observables; this converts to a one-shot value.
   */
  private async collectObservable<T>(factory: () => import('rxjs').Observable<T>): Promise<T> {
    const obs = factory();
    return await lastValueFrom(obs.pipe(take(1), timeout(10_000)));
  }

  private mapOrderType(type: SecOrderRequest['type']): OrderType {
    switch (type) {
      case 'market': return OrderType.MKT;
      case 'limit': return OrderType.LMT;
      case 'stop': return OrderType.STP;
      case 'stop_limit': return OrderType.STP_LMT;
    }
  }

  private mapTimeInForce(tif: SecOrderRequest['timeInForce']): TimeInForce {
    switch (tif) {
      case 'day': return TimeInForce.DAY;
      case 'gtc': return TimeInForce.GTC;
      case 'ioc': return TimeInForce.IOC;
      case 'fok': return TimeInForce.FOK;
    }
  }

  private mapIBOrder(o: { orderId?: number; contract?: Contract; order?: Order; orderState?: { status?: string } }): SecOrder {
    const symbol = o.contract?.symbol ?? '';
    const side = o.order?.action === OrderAction.BUY ? 'buy' as const : 'sell' as const;
    const qty = o.order?.totalQuantity ?? 0;
    const status = this.mapIBOrderStatus(o.orderState?.status ?? '');

    let type: SecOrder['type'] = 'market';
    switch (o.order?.orderType) {
      case OrderType.LMT: type = 'limit'; break;
      case OrderType.STP: type = 'stop'; break;
      case OrderType.STP_LMT: type = 'stop_limit'; break;
      case OrderType.MKT: default: type = 'market'; break;
    }

    let tif: SecOrder['timeInForce'] = 'day';
    switch (o.order?.tif) {
      case TimeInForce.GTC: tif = 'gtc'; break;
      case TimeInForce.IOC: tif = 'ioc'; break;
      case TimeInForce.FOK: tif = 'fok'; break;
      case TimeInForce.DAY: default: tif = 'day'; break;
    }

    return {
      id: String(o.orderId ?? 0),
      symbol,
      side,
      type,
      qty: typeof qty === 'number' ? qty : Number(qty),
      price: o.order?.lmtPrice,
      stopPrice: o.order?.auxPrice,
      timeInForce: tif,
      extendedHours: o.order?.outsideRth ?? false,
      status,
      filledPrice: undefined,
      filledQty: undefined,
      filledAt: undefined,
      createdAt: new Date(), // IB API doesn't expose order creation time in open orders
    };
  }

  private mapIBOrderStatus(ibStatus: string): SecOrder['status'] {
    switch (ibStatus) {
      case 'Filled':
        return 'filled';
      case 'PreSubmitted':
      case 'Submitted':
      case 'PendingSubmit':
      case 'PendingCancel':
      case 'ApiPending':
        return 'pending';
      case 'Cancelled':
      case 'ApiCancelled':
        return 'cancelled';
      case 'Inactive':
        return 'rejected';
      default:
        return 'pending';
    }
  }
}
