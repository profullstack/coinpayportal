import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { listActivePlans } from '@/lib/subscriptions/public-plans';

/**
 * GET /api/subscription-plans
 * List all available subscription plans
 * 
 * This endpoint is public and does not require authentication.
 * Returns all active subscription plans with their features and pricing.
 */
export async function GET(request: NextRequest) {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json(
        { success: false, error: 'Server configuration error' },
        { status: 500 }
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // Get all active subscription plans, formatted for the response. The
    // /pricing page renders from the same function.
    const { plans, error } = await listActivePlans(supabase);

    if (error) {
      console.error('Error fetching subscription plans:', error);
      return NextResponse.json(
        { success: false, error: 'Failed to fetch subscription plans' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      plans,
    });
  } catch (error) {
    console.error('Get subscription plans error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}