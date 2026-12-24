'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useWebWallet } from '@/components/web-wallet/WalletContext';
import { WalletSelector } from '@/components/web-wallet/WalletSelector';
import { PasswordInput } from '@/components/web-wallet/PasswordInput';
import { encodePayload, parseProofRequest, proveAddresses, type OwnershipProof, type ProofRequest } from '@/lib/web-wallet/ownership-proof';

const CHAIN = { bitcoin: 'Bitcoin', ethereum: 'Ethereum', solana: 'Solana' } as const;

/** Prove to another app that this wallet holds a list of addresses, with one approval. */
export default function ProveWalletPage() {
  const { hasWallet, isUnlocked, wallet, wallets, activeWalletId, unlock, isLoading, error } = useWebWallet();
  const [request, setRequest] = useState<ProofRequest | null>(null);
  const [app, setApp] = useState<{ name: string; origin: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [proofs, setProofs] = useState<OwnershipProof[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const r = parseProofRequest(window.location.hash);
        const res = await fetch(`/api/oauth/clients/lookup?client_id=${encodeURIComponent(r.clientId)}`);
        const c = res.ok ? await res.json() : null;
        if (!c?.origins?.[0]) throw new Error('CoinPay does not know the app that sent you here.');
        setApp({ name: c.name, origin: c.origins[0] });
        setRequest(r);
      } catch (e) {
        setProblem(e instanceof Error ? e.message : 'This request is not valid.');
      }
    })();
  }, []);

  const done = (p: ProofRequest['addresses'][number]) => proofs.some((x) => x.chain === p.chain && x.address === p.address);
  const left = request?.addresses.filter((a) => !done(a)) ?? [];

  const finish = (all: OwnershipProof[]) => {
    window.location.assign(`${app!.origin}/#/proved/${encodePayload({ account: request!.account, code: request!.code, proofs: all })}`);
  };

  const approve = async () => {
    if (!request || !app) return;
    setBusy(true);
    setProblem(null);
    try {
      if (!isUnlocked) {
        if (await unlock(password)) setPassword('');
        return; // The button now signs with the unlocked wallet.
      }
      const phrase = wallet?.getMnemonic();
      if (!phrase) throw new Error('This wallet cannot sign. Open one that has its recovery phrase on this device.');
      const r = await proveAddresses(phrase, { ...request, addresses: left }, app.origin);
      const all = [...proofs, ...r.proofs];
      setProofs(all);
      if (!r.proofs.length) throw new Error('None of the remaining addresses are in this wallet.');
      if (!r.missing.length || wallets.length < 2) finish(all);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Signing failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg space-y-6">
        <h1 className="text-2xl font-bold text-white">Prove your wallets</h1>
        {(problem || error) && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">{problem || error}</p>}
        {!request && !problem && <p className="text-gray-300">Checking the request.</p>}
        {request && app && (
          <>
            <p className="text-gray-200">
              <strong>{app.name}</strong> ({app.origin.replace('https://', '')}) asks you to prove these addresses are yours, for <strong>{request.account}</strong>.
              This moves no money and gives the app no access to your wallet.
            </p>
            <ul className="max-h-72 space-y-2 overflow-y-auto rounded-lg border border-white/10 p-3 text-sm">
              {request.addresses.map((a) => (
                <li key={a.chain + a.address} className="text-gray-300">
                  <span className="font-semibold">{CHAIN[a.chain]}</span>{done(a) ? ' (signed)' : ''}
                  <br />
                  <span className="break-all font-mono text-xs">{a.address}</span>
                </li>
              ))}
            </ul>
            {!hasWallet ? (
              <p className="text-gray-300">
                There is no CoinPay wallet on this device. <Link href="/web-wallet/import" className="text-purple-300 underline">Import it</Link>, then start again from {app.name}.
              </p>
            ) : (
              <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void approve(); }}>
                {wallets.length > 1 && <WalletSelector key={activeWalletId ?? ''} />}
                {!isUnlocked && <PasswordInput value={password} onChange={setPassword} placeholder="Wallet password" autoFocus />}
                <button type="submit" disabled={busy || isLoading || (!isUnlocked && !password)} className="w-full rounded-xl bg-purple-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-50">
                  {busy || isLoading ? 'Working' : isUnlocked ? (proofs.length ? 'Sign with this wallet too' : 'Prove my wallets') : 'Unlock'}
                </button>
              </form>
            )}
            {proofs.length > 0 && left.length > 0 && (
              <div className="space-y-3 text-sm text-gray-300">
                <p>{proofs.length} signed. {left.length} belong to another wallet: switch to it above, or finish now.</p>
                <button type="button" onClick={() => finish(proofs)} className="w-full rounded-xl border border-white/20 px-6 py-3 font-semibold text-white hover:bg-white/5">
                  Finish with {proofs.length}
                </button>
              </div>
            )}
            <p className="text-center text-sm"><a href={`${app.origin}/#/manage`} className="text-gray-400 underline hover:text-gray-200">Cancel</a></p>
          </>
        )}
      </div>
    </div>
  );
}
