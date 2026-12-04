import { Settings as SettingsIcon } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export function SettingsPage() {
  const { user, runtime, logout } = useAuth();

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="text-[14px] text-[#56645C] mt-1">
            Reserved workspace configuration and session overview.
          </p>
        </div>
      </header>

      <section className="ops-card p-6 max-w-[680px] space-y-5">
        <div className="flex items-start gap-3 pb-4 border-b border-[#EBF0EB]">
          <span className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#094D47] to-[#032522] text-white shadow-md flex items-center justify-center shrink-0">
            <SettingsIcon className="w-5 h-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="section-title">Workspace settings reserved</h2>
            <p className="text-[14px] text-[#526663] mt-1">
              Channel credentials, approval template configuration, and notification policies will be configured here in a future release.
            </p>
          </div>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[13.5px]">
          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-4">
            <dt className="text-[12px] font-medium text-[#526663]">Signed-in administrator</dt>
            <dd className="mt-1 font-semibold text-[#162624]">{user?.name}</dd>
            <dd className="text-[12.5px] text-[#526663] mt-0.5">{user?.email}</dd>
          </div>

          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-4">
            <dt className="text-[12px] font-medium text-[#526663]">Operational role</dt>
            <dd className="mt-1 font-semibold text-[#162624]">{user?.role}</dd>
            <dd className="text-[12.5px] text-[#526663] mt-0.5">
              Timezone: {runtime?.timezone || 'Asia/Kolkata'} (IST)
            </dd>
          </div>

          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-4 sm:col-span-2">
            <dt className="text-[12px] font-medium text-[#526663]">Messaging channel status</dt>
            <dd className="mt-1 font-semibold text-[#162624]">
              {runtime?.demoMode
                ? 'Local Demo Mode (simulated WhatsApp dispatch & webhooks)'
                : 'Live WhatsApp Business (Meta) Integration'}
            </dd>
            <dd className="text-[12.5px] text-[#526663] mt-0.5">
              AI drafting provider: {runtime?.aiProvider === 'groq' ? 'Groq fallback' : 'Gemini / shared AI router'}
            </dd>
          </div>
        </dl>

        <div className="pt-2 border-t border-[#EBF0EB] flex justify-end">
          <button
            type="button"
            onClick={() => logout()}
            className="btn-secondary h-10 px-4 text-[13px] text-[#A73535] border-[#E8CACA] hover:bg-[#FBEFEF]"
          >
            Sign out
          </button>
        </div>
      </section>
    </div>
  );
}
