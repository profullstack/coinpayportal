import { NextRequest, NextResponse } from 'next/server';
import { getEstimatedNetworkFee, getEstimatedNetworkFees } from '@/lib/rates/fees';
import { isUsdtTronEnabled } from '@/lib/wallets/system-wallet';

/**
 * Supported blockchains for fee estimation
 */
const BASE_BLOCKCHAINS = [
  'BTC', 'BCH', 'ETH', 'POL', 'SOL', 'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
  'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL',
  'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
];

/** Every chain a payment can be created on; USDT_TRON only once it is enabled. */
function supportedBlockchains(): string[] {
  return isUsdtTronEnabled() ? [...BASE_BLOCKCHAINS, 'USDT_TRON'] : BASE_BLOCKCHAINS;
}

/**
 * GET /api/fees
 * Get real-time network fee estimates for cryptocurrencies
 *
 * Query parameters:
 * - blockchain: Single blockchain code (e.g., "ETH", "USDC_POL")
 * - blockchains: Comma-separated list of blockchain codes
 *
 * If no parameters provided, returns fees for all supported blockchains
 */
export async function GET(request: NextRequest) {
  try {
    const SUPPORTED_BLOCKCHAINS_NOW = supportedBlockchains();
    const { searchParams } = new URL(request.url);
    const singleBlockchain = searchParams.get('blockchain');
    const multipleBlockchains = searchParams.get('blockchains');

    // Single blockchain request
    if (singleBlockchain) {
      const blockchain = singleBlockchain.toUpperCase();

      if (!SUPPORTED_BLOCKCHAINS_NOW.includes(blockchain)) {
        return NextResponse.json(
          {
            success: false,
            error: `Unsupported blockchain: ${blockchain}. Supported: ${SUPPORTED_BLOCKCHAINS_NOW.join(', ')}`
          },
          { status: 400 }
        );
      }

      const fee = await getEstimatedNetworkFee(blockchain);

      return NextResponse.json({
        success: true,
        blockchain,
        fee_usd: fee,
        cached: true, // Fee service has internal caching
        timestamp: new Date().toISOString(),
      });
    }

    // Multiple blockchains request
    let blockchainsToFetch: string[];

    if (multipleBlockchains) {
      blockchainsToFetch = multipleBlockchains
        .split(',')
        .map(b => b.trim().toUpperCase())
        .filter(b => SUPPORTED_BLOCKCHAINS_NOW.includes(b));

      if (blockchainsToFetch.length === 0) {
        return NextResponse.json(
          {
            success: false,
            error: `No valid blockchains provided. Supported: ${SUPPORTED_BLOCKCHAINS_NOW.join(', ')}`
          },
          { status: 400 }
        );
      }
    } else {
      // Return all supported blockchains
      blockchainsToFetch = SUPPORTED_BLOCKCHAINS_NOW;
    }

    const fees = await getEstimatedNetworkFees(blockchainsToFetch);

    // Format response with additional metadata
    const feesWithMetadata = Object.entries(fees).map(([blockchain, fee]) => ({
      blockchain,
      fee_usd: fee,
      display: fee < 0.01 ? `~$${fee.toFixed(4)}` : fee < 1 ? `~$${fee.toFixed(2)}` : `~$${fee.toFixed(2)}`,
    }));

    return NextResponse.json({
      success: true,
      fees: feesWithMetadata,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Fee estimation error:', error);

    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to estimate network fees',
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
