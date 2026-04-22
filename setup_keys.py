"""One-time script to generate Polymarket API credentials."""

import os
from dotenv import load_dotenv
from py_clob_client.client import ClobClient

load_dotenv()

pk = os.getenv("PK")
funder = os.getenv("FUNDER")

if not pk or pk == "YOUR_PRIVATE_KEY_WITHOUT_0x":
    print("ERROR: Set PK in .env first (private key without 0x prefix)")
    exit(1)
if not funder or funder == "0xYOUR_PROXY_WALLET_ADDRESS":
    print("ERROR: Set FUNDER in .env first (proxy wallet address with 0x)")
    exit(1)

client = ClobClient(
    host="https://clob.polymarket.com",
    key=pk,
    chain_id=137,
    signature_type=1,
    funder=funder,
)

creds = client.create_or_derive_api_creds()
print(f"API Key:    {creds.api_key}")
print(f"Secret:     {creds.api_secret}")
print(f"Passphrase: {creds.api_passphrase}")
print("\n=> Copy these values into .env as CLOB_API_KEY, CLOB_SECRET, CLOB_PASSPHRASE")
