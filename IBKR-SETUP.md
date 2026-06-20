# IBKR (Interactive Brokers) Provider Setup

## Prerequisites

1. An Interactive Brokers account (paper or live)
2. IB Gateway **or** Trader Workstation (TWS) installed and running

## Install IB Gateway

Download IB Gateway from the [IBKR website](https://www.interactivebrokers.com/en/trading/ibgateway-stable.php).

IB Gateway is a lightweight, headless connection to the IB API — preferred for automated trading over TWS.

### Linux

```bash
chmod +x ibgateway-stable-standalone-linux-x64.sh
./ibgateway-stable-standalone-linux-x64.sh
```

### macOS / Windows

Run the downloaded installer.

## Enable API Access

1. Launch IB Gateway (or TWS) and log in
2. Go to **Configure > Settings > API > Settings**
3. Check **Enable ActiveX and Socket Clients**
4. Check **Read-Only API** (uncheck if you need to place orders)
5. Set **Socket port**:
   - IB Gateway paper: **4002** (default)
   - IB Gateway live: **4001**
   - TWS paper: **7497**
   - TWS live: **7496**
6. Add `127.0.0.1` to **Trusted IPs** (or check "Allow connections from localhost only")
7. Click **Apply** / **OK**

## Port Reference

| Platform    | Paper Trading | Live Trading |
| ----------- | ------------- | ------------ |
| IB Gateway  | 4002          | 4001         |
| TWS         | 7497          | 7496         |

## Configure .env

Add the following to your `.env` file:

```env
IBKR_HOST=127.0.0.1
IBKR_PORT=4002
IBKR_CLIENT_ID=1
```

- **IBKR_HOST**: IP of the machine running IB Gateway/TWS (default `127.0.0.1`)
- **IBKR_PORT**: Socket port (default `4002` for IB Gateway paper)
- **IBKR_CLIENT_ID**: Client ID for the API connection (default `1`). Each concurrent connection needs a unique ID.

## Configure securities.json

Set the provider to `ibkr` in `data/config/securities.json`:

```json
{
  "allowedSymbols": ["AAPL", "MSFT", "GOOGL", "AMZN", "NVDA", "META", "TSLA", "SPY", "QQQ"],
  "provider": {
    "type": "ibkr"
  }
}
```

## Paper Trading

To use paper trading:

1. Log into IB Gateway / TWS with your **paper trading** credentials
2. Use port **4002** (Gateway) or **7497** (TWS)
3. Paper trading accounts have a `DU` prefix (e.g., `DU1234567`)

## Troubleshooting

- **Connection refused**: Ensure IB Gateway/TWS is running and API is enabled
- **No managed accounts**: Check that you are logged in and the API port matches your config
- **Order rejected**: Verify your paper account has sufficient buying power and the symbol is tradeable
- **Multiple clients**: Each API client needs a unique `IBKR_CLIENT_ID`
