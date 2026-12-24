import React from 'react';
import { useDairyERP } from '../../context/DairyERPContext';
import { translate } from '../../i18n';
import {
  LayoutDashboard,
  Radio,
  Milk,
  Boxes,
  Users,
  Wheat,
  Scale,
  FlaskConical,
  Snowflake,
  Factory,
  PackageSearch,
  Box,
  Warehouse,
  Truck,
  ShoppingCart,
  CreditCard,
  TrendingUp,
  FileSpreadsheet,
  BrainCircuit,
  Settings,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  Sprout,
  UserRound,
} from 'lucide-react';

export interface NavItem {
  id: string;
  number: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: string;
  group: 'OVERVIEW' | 'PROCUREMENT' | 'PLANT OPERATIONS' | 'SUPPLY CHAIN' | 'COMMERCIAL & FINANCE' | 'ADMINISTRATION' | 'SVKK' | 'FARMER';
}

export const NAV_GROUPS: Array<{ group: NavItem['group']; items: NavItem[] }> = [
  { group: 'OVERVIEW', items: [
    { id: 'dashboard', number: '01', label: 'Dashboard', icon: LayoutDashboard, group: 'OVERVIEW' },
    { id: 'control-tower', number: '19', label: 'Control Tower', icon: Radio, group: 'OVERVIEW' },
    { id: 'reports', number: '17', label: 'Reports', icon: FileSpreadsheet, group: 'OVERVIEW' },
    { id: 'ai-intelligence', number: '18', label: 'AI Intelligence', icon: BrainCircuit, group: 'OVERVIEW' },
  ] },
  { group: 'PROCUREMENT', items: [
    { id: 'milk-ops', number: '02', label: 'Milk Operations', icon: Milk, group: 'PROCUREMENT' },
    { id: 'milk-collection', number: '03', label: 'Milk Collection', icon: Scale, group: 'PROCUREMENT' },
    { id: 'farmers', number: '08', label: 'Farmers & Procurement', icon: Users, group: 'PROCUREMENT' },
    { id: 'cattle', number: '07', label: 'Cattle Herd', icon: Boxes, group: 'PROCUREMENT' },
    { id: 'feed', number: '09', label: 'Feed Management', icon: Wheat, group: 'PROCUREMENT' },
  ] },
  { group: 'PLANT OPERATIONS', items: [
    { id: 'quality', number: '04', label: 'Quality Testing', icon: FlaskConical, group: 'PLANT OPERATIONS' },
    { id: 'chilling', number: '05', label: 'Chilling & Milk Pool', icon: Snowflake, group: 'PLANT OPERATIONS' },
    { id: 'processing', number: '06', label: 'Dairy Processing', icon: Factory, group: 'PLANT OPERATIONS' },
  ] },
  { group: 'SUPPLY CHAIN', items: [
    { id: 'products', number: '10', label: 'Products', icon: PackageSearch, group: 'SUPPLY CHAIN' },
    { id: 'packaging', number: '11', label: 'Packaging', icon: Box, group: 'SUPPLY CHAIN' },
    { id: 'inventory', number: '12', label: 'Inventory', icon: Warehouse, group: 'SUPPLY CHAIN' },
    { id: 'distribution', number: '13', label: 'Distribution & Fleet', icon: Truck, group: 'SUPPLY CHAIN' },
  ] },
  { group: 'COMMERCIAL & FINANCE', items: [
    { id: 'sales', number: '14', label: 'Sales & Orders', icon: ShoppingCart, group: 'COMMERCIAL & FINANCE' },
    { id: 'payments', number: '15', label: 'Payments', icon: CreditCard, group: 'COMMERCIAL & FINANCE' },
    { id: 'finance', number: '16', label: 'Finance & Profitability', icon: TrendingUp, group: 'COMMERCIAL & FINANCE' },
  ] },
  { group: 'ADMINISTRATION', items: [
    { id: 'settings', number: '20', label: 'Settings', icon: Settings, group: 'ADMINISTRATION' },
  ] },
  { group: 'SVKK', items: [
    { id: 'svkk', number: '21', label: 'SVKK — Gaon Se', icon: Sprout, group: 'SVKK' },
  ] },
  { group: 'FARMER', items: [
    { id: 'farmer-portal', number: '22', label: 'Farmer Portal', icon: UserRound, group: 'FARMER' },
  ] },
];

interface SidebarProps {
  currentModule: string;
  onSelectModule: (id: string) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentModule,
  onSelectModule,
  collapsed,
  onToggleCollapse,
}) => {
  const { language, currentRole } = useDairyERP();
  // The Farmer role sees ONLY its own portal — no business modules.
  // Every other role sees everything except the Farmer Portal entry.
  const visibleGroups = NAV_GROUPS.map((grp) => ({
    ...grp,
    items: grp.items.filter((item) => {
      if (currentRole === 'Farmer') return item.id === 'farmer-portal';
      return item.id !== 'farmer-portal';
    }),
  })).filter((grp) => grp.items.length > 0);
  return (
    <aside
      className={`fixed top-0 bottom-0 left-0 z-30 flex flex-col bg-[#fffdf8]/85 backdrop-blur-xl border-r border-[#e5d9c3] transition-all duration-300 select-none shadow-[2px_0_12px_rgba(74,46,27,0.06)] ${
        collapsed ? 'w-[72px]' : 'w-64'
      }`}
    >
      {/* Brand Header */}
      <div className="h-16 flex items-center justify-between px-4 border-b border-[#ead9c2] shrink-0 bg-white/40">
        {!collapsed ? (
          <div className="flex items-center gap-3 overflow-hidden">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#b4471f] via-[#8a3413] to-[#2e1f14] flex items-center justify-center text-white font-bold text-sm shadow-[0_4px_14px_rgba(27,67,50,0.35),inset_0_1px_2px_rgba(255,255,255,0.4)] shrink-0 transition-transform duration-300 hover:rotate-3 hover:scale-105">
              <Milk className="w-5 h-5 text-gold-100" />
            </div>
            <div className="truncate">
              <div className="text-base font-bold text-[#241710] tracking-tight leading-none flex items-center gap-1.5 font-sans">
                <span>DairyOS</span>
                <span className="w-2 h-2 rounded-full bg-[#c59b27] shadow-[0_0_8px_#c59b27]" />
              </div>
              <div className="text-[10px] text-stone-500 font-mono mt-0.5 tracking-wider uppercase font-semibold">
                {import.meta.env.VITE_DEMO_MODE === 'true' ? 'Browser Sample Demo' : 'Enterprise Workspace'}
              </div>
            </div>
          </div>
        ) : (
          <div className="mx-auto">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#b4471f] to-[#8a3413] flex items-center justify-center text-white font-bold text-sm shadow-[0_4px_12px_rgba(27,67,50,0.3)] transition-transform duration-300 hover:scale-105">
              <Milk className="w-5 h-5" />
            </div>
          </div>
        )}

        <button
          onClick={onToggleCollapse}
          className="p-1.5 rounded-lg text-stone-400 hover:text-[#8a3413] hover:bg-white/80 transition-all cursor-pointer shadow-2xs"
          title={collapsed ? 'Expand Sidebar' : 'Collapse Sidebar'}
          aria-label={collapsed ? 'Expand Sidebar' : 'Collapse Sidebar'}
        >
          {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
        </button>
      </div>


      {/* Navigation Groups */}
      <nav className="flex-1 overflow-y-auto py-4 px-2.5 space-y-4">
        {visibleGroups.map((grp) => (
          <div key={grp.group} className="space-y-0.5">
            {!collapsed && (
              <div className="px-3 py-1 text-[10px] font-bold tracking-wider text-stone-400 uppercase font-mono">
                {({ 'OVERVIEW': language === 'hi' ? 'अवलोकन' : 'Overview', 'PROCUREMENT': language === 'hi' ? 'दूध खरीद' : 'Procurement', 'PLANT OPERATIONS': language === 'hi' ? 'प्लांट संचालन' : 'Plant Operations', 'SUPPLY CHAIN': language === 'hi' ? 'आपूर्ति श्रृंखला' : 'Supply Chain', 'COMMERCIAL & FINANCE': language === 'hi' ? 'बिक्री और वित्त' : 'Commercial & Finance', 'ADMINISTRATION': language === 'hi' ? 'प्रशासन' : 'Administration', 'SVKK': 'SVKK — Gaon Se', 'FARMER': language === 'hi' ? 'किसान' : 'Farmer' } as Record<NavItem['group'], string>)[grp.group]}
              </div>
            )}
            {grp.items.map((item) => {
              const Icon = item.icon;
              const isActive = currentModule === item.id;

              return (
                <button
                  key={item.id}
                  onClick={() => onSelectModule(item.id)}
                  title={collapsed ? `${item.number} ${translate(language, item.label)}` : undefined}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm transition-colors duration-150 text-left relative group cursor-pointer  ${
                    isActive
                      ? 'bg-[#f7ead6] text-[#4a2e1b] font-semibold border border-[#e8d3ae]'
                      : 'text-stone-600 hover:text-[#241710] hover:bg-[#fdf3e3]'
                  }`}
                >
                  {/* Gold active marker — the selected module is unmistakable */}
                  {isActive && (
                    <span className="absolute left-0 top-1/2 -translate-y-1/2 w-1 h-6 rounded-full bg-[#c59b27]" />
                  )}
                  <Icon
                    className={`w-4 h-4 shrink-0 transition-transform duration-200 ${
                      isActive ? 'text-[#b4471f] ' : 'text-stone-400 group-hover:text-[#b4471f] '
                    }`}
                  />

                  {!collapsed && (
                    <div className="flex-1 flex items-center justify-between min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={`text-[10px] font-mono shrink-0 ${isActive ? 'text-[#b4471f] font-semibold' : 'text-stone-400'}`}>
                          {item.number}
                        </span>
                        {/* Labels wrap instead of truncating (2026-12-24 revamp:
                            "Farmers & Procurement" used to read "Farmers & Procure…"). */}
                        <span className="leading-snug">{translate(language, item.label)}</span>
                      </div>
                      {item.badge && (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full font-semibold shrink-0 bg-[#fbf7ec] text-[#855e16] border border-[#f0e2bd] shadow-2xs">
                          {item.badge}
                        </span>
                      )}
                    </div>
                  )}
                </button>

              );
            })}
          </div>
        ))}
      </nav>

      {/* Footer Info */}
      {!collapsed ? (
        <div className="p-3.5 border-t border-[#ede8df] bg-[#faf8f4]/60 text-xs text-stone-500">
          <div className="flex items-center justify-between font-mono text-[10px] mb-1">
            <span className="font-bold text-[#241710] flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[#b4471f]" />
              DairyOS Demo
            </span>
            <span className="text-[#8a3413] flex items-center gap-1 font-semibold">
              <span className="w-1.5 h-1.5 rounded-full bg-[#b4471f] animate-pulse" />
              LOCAL
            </span>
          </div>
          <div className="truncate text-stone-400 text-[10px]">{import.meta.env.VITE_DEMO_MODE === 'true' ? 'Sample data · not live telemetry' : 'Mass Balance Reconciliation Nominal'}</div>
        </div>
      ) : (
        <div className="p-2.5 border-t border-[#ede8df] flex justify-center bg-[#faf8f4]/60">
          <span className="w-2 h-2 rounded-full bg-[#b4471f]" title="Operational Online" />
        </div>
      )}
    </aside>
  );
};
