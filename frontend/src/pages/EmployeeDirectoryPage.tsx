import React, { useEffect, useState } from 'react';
import { Plus, Search, UserCheck, Users, UserX } from 'lucide-react';
import { apiFetch } from '../api/client';
import { EmployeeRecord } from '../types';
import { MultiSelectDropdown } from '../components/MultiSelectDropdown';

export function EmployeeDirectoryPage() {
  const [search, setSearch] = useState('');
  const [departments, setDepartments] = useState<string[]>([]);
  const [designations, setDesignations] = useState<string[]>([]);
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<EmployeeRecord[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [totalDirectory, setTotalDirectory] = useState(0);
  const [deptOptions, setDeptOptions] = useState<string[]>([]);
  const [desigOptions, setDesigOptions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  // Add employee form state
  const [showAddForm, setShowAddForm] = useState(false);
  const [newEmpId, setNewEmpId] = useState('');
  const [newName, setNewName] = useState('');
  const [newDept, setNewDept] = useState('');
  const [newDesig, setNewDesig] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState('');

  useEffect(() => {
    setPage(1);
  }, [search, departments, designations]);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError('');
      try {
        const qs = new URLSearchParams();
        qs.set('page', String(page));
        qs.set('pageSize', '50');
        if (search.trim()) qs.set('search', search.trim());
        if (departments.length > 0) qs.set('departments', departments.join(','));
        if (designations.length > 0) qs.set('designations', designations.join(','));

        const res = await apiFetch<{
          items: EmployeeRecord[];
          pagination: {
            totalMatching: number;
            totalPages: number;
            totalDirectoryCount: number;
          };
          facets: { departments: string[]; designations: string[] };
        }>(`/employees?${qs.toString()}`);

        if (!active) return;
        setItems(res.items);
        setTotalMatching(res.pagination.totalMatching);
        setTotalPages(res.pagination.totalPages);
        setTotalDirectory(res.pagination.totalDirectoryCount);
        setDeptOptions(res.facets.departments);
        setDesigOptions(res.facets.designations);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load directory.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [page, search, departments, designations, reloadTick]);

  async function handleAddEmployee(e: React.FormEvent) {
    e.preventDefault();
    setAddError('');
    setAdding(true);
    try {
      await apiFetch('/employees', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: newEmpId.trim() || undefined,
          name: newName.trim(),
          department: newDept.trim(),
          designation: newDesig.trim(),
          whatsappNumber: newPhone.trim(),
        }),
      });
      setNewEmpId('');
      setNewName('');
      setNewDept('');
      setNewDesig('');
      setNewPhone('');
      setShowAddForm(false);
      setReloadTick((t) => t + 1);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Failed to add employee.');
    } finally {
      setAdding(false);
    }
  }

  async function toggleOptOut(emp: EmployeeRecord) {
    const nextConsent = emp.consentStatus === 'Opted-In' ? 'Opted-Out' : 'Opted-In';
    try {
      await apiFetch(`/employees/${encodeURIComponent(emp.employeeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ consentStatus: nextConsent }),
      });
      setItems((prev) =>
        prev.map((row) =>
          row.employeeId === emp.employeeId
            ? {
                ...row,
                consentStatus: nextConsent,
                eligible: row.active && nextConsent === 'Opted-In' && row.isValidNumber,
                eligibilityLabel:
                  row.active && nextConsent === 'Opted-In' && row.isValidNumber
                    ? 'Eligible'
                    : nextConsent === 'Opted-Out'
                      ? 'Opted-Out'
                      : row.eligibilityLabel,
              }
            : row
        )
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update consent.');
    }
  }

  const pageEligibleCount = items.filter((i) => i.eligible).length;
  const pageExcludedCount = items.length - pageEligibleCount;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="page-title">Employee Directory</h1>
          <p className="text-[14px] text-[#56645C] mt-1">
            Hospital roster with WhatsApp delivery eligibility and opt-in consent controls.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setAddError('');
            setShowAddForm((prev) => !prev);
          }}
          className="btn-primary h-[44px] px-4 text-[14px] w-full sm:w-auto"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          {showAddForm ? 'Close form' : 'Add employee'}
        </button>
      </header>

      {/* Compact Directory Summary Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4" aria-label="Directory summary">
        <div className="ops-card px-5 py-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium text-[#526663]">Total in Employee Directory</div>
            <div className="text-[22px] font-semibold text-[#162624] tabular-nums mt-0.5">
              {totalDirectory.toLocaleString('en-IN')}
            </div>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[#E6F4F1] text-[#0F766E] shadow-sm flex items-center justify-center shrink-0">
            <Users className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
        </div>

        <div className="ops-card px-5 py-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium text-[#526663]">Matching current filters</div>
            <div className="text-[22px] font-semibold text-[#162624] tabular-nums mt-0.5">
              {totalMatching.toLocaleString('en-IN')}
            </div>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[#E6F4F1] text-[#0F766E] shadow-sm flex items-center justify-center shrink-0">
            <UserCheck className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
        </div>

        <div className="ops-card px-5 py-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium text-[#526663]">Page eligibility breakdown</div>
            <div className="text-[14px] font-semibold text-[#162624] tabular-nums mt-1">
              <span className="text-[#0F766E]">{pageEligibleCount} eligible</span>
              <span className="text-[#D8E3E0] mx-1.5">·</span>
              <span className="text-[#526663]">{pageExcludedCount} excluded</span>
            </div>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[#EEF3F2] text-[#526663] shadow-sm flex items-center justify-center shrink-0">
            <UserX className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
        </div>
      </section>

      {showAddForm && (
        <form onSubmit={handleAddEmployee} className="ops-card p-5 md:p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-[#EBF0EB] pb-3">
            <div>
              <h2 className="section-title">Add employee</h2>
              <p className="text-[13px] text-[#56645C]">
                New staff contacts default to Opted-In so they are immediately selectable for campaigns.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
            <div>
              <label htmlFor="add-emp-id" className="block text-[12.5px] font-medium text-[#18251F] mb-1">
                Employee ID (optional)
              </label>
              <input
                id="add-emp-id"
                type="text"
                value={newEmpId}
                onChange={(e) => setNewEmpId(e.target.value)}
                placeholder="Auto-assigned"
                className="field w-full h-10 px-3 text-[13px]"
              />
            </div>

            <div>
              <label htmlFor="add-emp-name" className="block text-[12.5px] font-medium text-[#18251F] mb-1">
                Full name
              </label>
              <input
                id="add-emp-name"
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Dr. Ananya Rao"
                className="field w-full h-10 px-3 text-[13px]"
              />
            </div>

            <div>
              <label htmlFor="add-emp-dept" className="block text-[12.5px] font-medium text-[#18251F] mb-1">
                Department
              </label>
              <input
                id="add-emp-dept"
                type="text"
                required
                value={newDept}
                onChange={(e) => setNewDept(e.target.value)}
                placeholder="Administration"
                className="field w-full h-10 px-3 text-[13px]"
              />
            </div>

            <div>
              <label htmlFor="add-emp-desig" className="block text-[12.5px] font-medium text-[#18251F] mb-1">
                Designation
              </label>
              <input
                id="add-emp-desig"
                type="text"
                required
                value={newDesig}
                onChange={(e) => setNewDesig(e.target.value)}
                placeholder="Medical Officer"
                className="field w-full h-10 px-3 text-[13px]"
              />
            </div>

            <div>
              <label htmlFor="add-emp-phone" className="block text-[12.5px] font-medium text-[#18251F] mb-1">
                WhatsApp number
              </label>
              <input
                id="add-emp-phone"
                type="tel"
                required
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                placeholder="9551382296"
                className="field w-full h-10 px-3 text-[13px]"
              />
            </div>
          </div>

          {addError && (
            <div role="alert" className="text-[13px] text-[#A73535]">
              {addError}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="btn-secondary h-10 px-4 text-[13px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={adding}
              className="btn-primary h-10 px-5 text-[13px] disabled:opacity-50"
            >
              {adding ? 'Saving…' : 'Save employee'}
            </button>
          </div>
        </form>
      )}

      {/* Search & Multi-select Filters */}
      <section className="ops-card p-4 flex flex-col lg:flex-row lg:items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search
            className="w-4 h-4 text-[#56645C] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name, employee ID, phone, or department…"
            aria-label="Search employees"
            className="field w-full h-10 pl-9 pr-3 text-[13.5px]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <MultiSelectDropdown
            label="Department"
            options={deptOptions}
            selected={departments}
            onChange={setDepartments}
          />
          <MultiSelectDropdown
            label="Designation"
            options={desigOptions}
            selected={designations}
            onChange={setDesignations}
          />
          {(search || departments.length > 0 || designations.length > 0) && (
            <button
              type="button"
              onClick={() => {
                setSearch('');
                setDepartments([]);
                setDesignations([]);
              }}
              className="btn-secondary h-10 px-3.5 text-[13px]"
            >
              Clear filters
            </button>
          )}
        </div>
      </section>

      {error && (
        <div
          role="alert"
          className="text-[13.5px] text-[#A73535] bg-[#FBEFEF] border border-[#EBC7C7] rounded-[10px] p-4"
        >
          {error}
        </div>
      )}

      {/* Directory Table */}
      <section className="ops-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-[13.5px]">
            <thead className="bg-[#F1F4F0] text-[#56645C]">
              <tr>
                <th className="py-3 px-4 font-medium border-b border-[#DCE3DD] w-16">No.</th>
                <th className="py-3 px-4 font-medium border-b border-[#DCE3DD]">Employee</th>
                <th className="py-3 px-4 font-medium border-b border-[#DCE3DD]">Department & Role</th>
                <th className="py-3 px-4 font-medium border-b border-[#DCE3DD]">WhatsApp Number</th>
                <th className="py-3 px-4 font-medium border-b border-[#DCE3DD]">Consent</th>
                <th className="py-3 px-4 font-medium border-b border-[#DCE3DD]">Eligibility</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EBF0EB] bg-white">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-[#56645C]">
                    Loading Employee Directory…
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-[#56645C]">
                    No employees matched your filters.
                  </td>
                </tr>
              ) : (
                items.map((emp) => (
                  <tr key={emp.employeeId} className="hover:bg-[#F7F8F5] transition-colors">
                    <td className="py-3 px-4 tabular-nums font-medium text-[#56645C]">
                      #{emp.selectionNumber}
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-semibold text-[#18251F]">{emp.name}</div>
                      <div className="text-[12px] text-[#56645C] tabular-nums">{emp.employeeId}</div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-[#18251F]">{emp.department}</div>
                      <div className="text-[12px] text-[#56645C]">{emp.designation}</div>
                    </td>
                    <td className="py-3 px-4 tabular-nums font-mono text-[12.5px] text-[#18251F]">
                      {emp.maskedNumber}
                    </td>
                    <td className="py-3 px-4">
                      <div className="inline-flex items-center gap-1.5 text-[13px] text-[#18251F]">
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            emp.consentStatus === 'Opted-In' ? 'bg-[#0F766E]' : 'bg-[#B43838]'
                          }`}
                          aria-hidden="true"
                        />
                        {emp.consentStatus}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full border text-[12px] font-medium ${
                            emp.eligible
                              ? 'bg-[#E6F4F1] text-[#0F766E] border-[#B2D3CE]'
                              : 'bg-[#FDF0F0] text-[#B43838] border-[#EBC7C7]'
                          }`}
                        >
                          {emp.eligibilityLabel}
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleOptOut(emp)}
                          className="text-[12px] font-medium text-[#526663] underline hover:text-[#0F766E]"
                        >
                          {emp.consentStatus === 'Opted-In' ? 'Opt out' : 'Opt in'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-4 py-3 border-t border-[#DCE3DD] bg-[#F7F8F5] flex flex-wrap items-center justify-between gap-3 text-[13px] text-[#56645C]">
          <span className="tabular-nums">
            Showing page {page} of {totalPages} ({totalMatching} matching records)
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="btn-secondary h-9 px-3.5 text-[13px] disabled:opacity-45"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="btn-secondary h-9 px-3.5 text-[13px] disabled:opacity-45"
            >
              Next
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
