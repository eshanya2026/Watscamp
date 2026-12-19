import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ActivityProvider } from './context/ActivityContext';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { CampaignsPage } from './pages/CampaignsPage';
import { CampaignWorkspacePage } from './pages/CampaignWorkspacePage';
import { EmployeeDirectoryPage } from './pages/EmployeeDirectoryPage';
import { ReportsPage } from './pages/ReportsPage';
import { LiveMonitorPage } from './pages/LiveMonitorPage';
import { SettingsPage } from './pages/SettingsPage';
import { AuditLogPage } from './pages/AuditLogPage';

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || 'Unexpected rendering error.' };
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#EEF4F2] flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-[#DCE7E2] bg-white p-6 shadow-sm text-center space-y-3">
            <h2 className="text-lg font-semibold text-[#0F2321]">Something went wrong</h2>
            <p className="text-sm text-[#56645C]">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center justify-center rounded-xl bg-[#074742] px-4 py-2 text-sm font-semibold text-white hover:bg-[#095950]"
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen bg-[#F7F8F5] flex items-center justify-center text-[14px] text-[#56645C]">
        Checking session...
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

export function App() {
  return (
    <AppErrorBoundary>
      <AuthProvider>
      <BrowserRouter>
        <ActivityProvider>
          <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <Layout />
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/dashboard" replace />} />
            <Route path="dashboard" element={<DashboardPage />} />
            <Route path="campaigns" element={<CampaignsPage />} />
            <Route path="campaigns/new" element={<CampaignWorkspacePage />} />
            <Route path="campaigns/draft/:draftId" element={<CampaignWorkspacePage />} />
            <Route path="live" element={<LiveMonitorPage />} />
            <Route path="employees" element={<EmployeeDirectoryPage />} />
            <Route path="reports" element={<ReportsPage />} />
            <Route path="auditlog" element={<AuditLogPage />} />
            <Route path="settings" element={<SettingsPage />} />
          </Route>
          <Route path="ui/1" element={<CampaignsPage />} />
          <Route path="ui/2" element={<DashboardPage />} />
          <Route path="ui/3" element={<LiveMonitorPage />} />
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        </ActivityProvider>
      </BrowserRouter>
      </AuthProvider>
    </AppErrorBoundary>
  );
}

export default App;

