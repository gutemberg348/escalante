import { useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from './api/client.js';
import Login from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Members from './pages/Members.jsx';
import Wings from './pages/Wings.jsx';
import Seniority from './pages/Seniority.jsx';
import Competencies from './pages/Competencies.jsx';
import ServiceSlots from './pages/ServiceSlots.jsx';
import ScheduleManagement from './pages/ScheduleManagement.jsx';
import WhatsApp from './pages/WhatsApp.jsx';
import CommandGuide from './pages/CommandGuide.jsx';
import Settings from './pages/Settings.jsx';

const links = [
  ['/dashboard', 'Visão geral', 'overview'],
  ['/efetivo', 'Efetivo', 'members'],
  ['/alas', 'Alas', 'wings'],
  ['/antiguidade', 'Antiguidade', 'seniority'],
  ['/horarios', 'Gestão do mês', 'calendar'],
  ['/gerenciar-escala', 'Gerenciar escala', 'schedule'],
  ['/whatsapp', 'WhatsApp', 'whatsapp'],
  ['/comandos', 'Comandos', 'commands'],
  ['/configuracoes', 'Configurações', 'settings']
];

const roleLabels = {
  ADMIN: 'Administrador',
  SCHEDULER: 'Escalante',
  APPROVING_AUTHORITY: 'Autoridade aprovadora',
  SYSTEM_OPERATOR: 'Operador do sistema'
};

function NavigationIcon({ name }) {
  const paths = {
    overview: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.4" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.4" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.4" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.4" /></>,
    members: <><circle cx="12" cy="8" r="3.25" /><path d="M5.5 20c.55-3.2 2.72-5 6.5-5s5.95 1.8 6.5 5" /><path d="M4.1 10.2a2.8 2.8 0 0 0 1.46.43M19.9 10.2a2.8 2.8 0 0 1-1.46.43" /></>,
    wings: <path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5" />,
    seniority: <path d="M6 20V4m-3 3 3-3 3 3M13 6h8m-8 6h6m-6 6h4" />,
    calendar: <><rect x="3.5" y="5.2" width="17" height="15.2" rx="2" /><path d="M7.5 3.5v3.4M16.5 3.5v3.4M3.5 10h17M8 14h.01M12 14h.01M16 14h.01M8 17.5h.01M12 17.5h.01" /></>,
    schedule: <><rect x="4" y="3.5" width="16" height="17" rx="2" /><path d="M8 3.5v3M16 3.5v3M7.5 10h9M7.5 14h9M7.5 17h5" /></>,
    commands: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m7 9 3 3-3 3m6 0h4" /></>,
    logout: <path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m3-12 4 4-4 4m-6-4h10" />,
    whatsapp: <><path d="M19.8 11.7a7.75 7.75 0 0 1-11.43 6.84L4 19.8l1.28-4.13a7.75 7.75 0 1 1 14.52-3.97Z" /><path d="M9 8.3c.2-.46.42-.47.63-.47h.3c.18 0 .38.03.5.3l.72 1.72c.1.25.04.44-.05.58l-.32.38c-.1.11-.2.23-.08.43.12.2.54.88 1.16 1.42.8.7 1.47.92 1.68 1.03.2.1.32.08.44-.05l.55-.64c.14-.17.29-.14.49-.07l1.56.73c.25.11.4.17.46.27.06.1.06.57-.13 1.1-.18.53-1.04 1.02-1.44 1.08-.37.06-.85.09-1.38-.08a12.55 12.55 0 0 1-1.2-.44 9.73 9.73 0 0 1-3.74-3.3c-.24-.33-.95-1.27-.95-2.43 0-1.16.61-1.73.82-1.97Z" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="m19.35 14.85.08.06-.03.1-1.18 2.04-.1.03-1.32-.54a7.7 7.7 0 0 1-1.6.93l-.2 1.4-.08.08h-2.35l-.08-.08-.2-1.4a7.7 7.7 0 0 1-1.6-.93l-1.32.54-.1-.03-1.18-2.04-.03-.1.08-.06 1.12-.86a7.43 7.43 0 0 1 0-1.86l-1.12-.86-.08-.06.03-.1L9.3 8.1l.1-.03 1.32.54a7.7 7.7 0 0 1 1.6-.93l.2-1.4.08-.08h2.35l.08.08.2 1.4a7.7 7.7 0 0 1 1.6.93l1.32-.54.1.03 1.18 2.04.03.1-.08.06-1.12.86c.1.61.1 1.25 0 1.86l1.12.86Z" /></>
  };

  return <svg className="navigation-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function Layout() {
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light');
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 950px)').matches);
  const sidebar = useRef(null);
  const main = useRef(null);
  const menuButton = useRef(null);
  const closeButton = useRef(null);
  const session = useQuery({ queryKey: ['me'], queryFn: () => api.get('/auth/me').then((response) => response.data.user), retry: false });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('escala-theme', theme); } catch { /* Keep the theme for this session when storage is unavailable. */ }
  }, [theme]);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 950px)');
    const resize = () => { setMobile(media.matches); if (!media.matches) setMenuOpen(false); };
    media.addEventListener('change', resize);
    return () => media.removeEventListener('change', resize);
  }, []);
  useEffect(() => { setMenuOpen(false); }, [location.pathname]);
  useEffect(() => {
    if (sidebar.current) sidebar.current.inert = mobile && !menuOpen;
    if (main.current) main.current.inert = mobile && menuOpen;
  }, [mobile, menuOpen, session.isLoading]);
  useEffect(() => {
    if (!mobile || !menuOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeButton.current?.focus();
    const keydown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); setMenuOpen(false); }
      if (event.key !== 'Tab') return;
      const focusable = [...(sidebar.current?.querySelectorAll('a[href],button:not([disabled])') || [])];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', keydown);
      if (main.current) main.current.inert = false;
      if (window.matchMedia('(max-width: 950px)').matches) menuButton.current?.focus();
    };
  }, [mobile, menuOpen]);

  if (session.isLoading) return <div className="centered">Carregando...</div>;
  if (session.isError) return <Navigate to="/login" replace />;
  const logout = async () => { await api.post('/auth/logout'); navigate('/login'); };

  const currentPage = links.find(([to]) => location.pathname === to)?.[1] || 'Central de operação';
  const { name, role } = session.data;
  const initials = name.trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join('').toLocaleUpperCase('pt-BR');
  return <div className="shell">
    {mobile && menuOpen && <button type="button" className="navigation-backdrop" tabIndex={-1} aria-label="Fechar menu lateral" onClick={() => setMenuOpen(false)} />}
    <aside ref={sidebar} id="app-navigation" className={`app-sidebar${menuOpen ? ' is-open' : ''}`} role={mobile ? 'dialog' : undefined} aria-modal={mobile && menuOpen ? true : undefined} aria-hidden={mobile && !menuOpen ? true : undefined} aria-label="Menu principal">
    <div className="sidebar-head"><div className="brand"><span className="brand-mark">C</span><span className="brand-name">ESCALA</span></div>
      <button ref={closeButton} type="button" className="mobile-menu-close" aria-label="Fechar menu" onClick={() => setMenuOpen(false)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button></div>
    <div className="nav-label">OPERAÇÃO</div>
    <nav aria-label="Páginas do painel">{links.map(([to, label, icon]) => <NavLink key={to} to={to} onClick={() => setMenuOpen(false)}><span className="nav-icon"><NavigationIcon name={icon} /></span><span className="nav-link-label">{label}</span></NavLink>)}</nav>
    <div className="sidebar-foot">
      <div className="sidebar-account">
        <span className="sidebar-account-avatar" aria-hidden="true">{initials}</span>
        <div className="sidebar-account-identity">
          <strong title={name}>{name}</strong>
          <span>{roleLabels[role] ?? role.replaceAll('_', ' ')}</span>
        </div>
        <button type="button" className="sidebar-logout" aria-label="Sair da conta" onClick={logout}>
          <NavigationIcon name="logout" /> Sair
        </button>
      </div>
    </div>
  </aside><main ref={main} aria-hidden={mobile && menuOpen ? true : undefined}><div className="topbar"><div className="topbar-start"><button ref={menuButton} type="button" className="mobile-menu-toggle" aria-label="Abrir menu de navegação" aria-expanded={mobile && menuOpen} aria-controls="app-navigation" onClick={() => setMenuOpen(true)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg></button><div className="topbar-heading"><span className="eyebrow">CICC / GESTÃO DE ESCALA</span><strong>{currentPage}</strong></div></div><div className="topbar-tools"><div className="topbar-status"><span /><span className="topbar-status-label">Sistema operacional</span></div><button type="button" className="theme-toggle" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label={theme === 'dark' ? 'Ativar tema claro' : 'Ativar tema escuro'} title={theme === 'dark' ? 'Ativar tema claro' : 'Ativar tema escuro'}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{theme === 'dark' ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></> : <path d="M20.8 13.2A9 9 0 0 1 10.8 3.1 9 9 0 1 0 20.8 13.2Z" />}</svg></button></div></div>
    <div className="page-content"><Routes>
      <Route path="/alas" element={<Wings />} />
      <Route path="/comandos" element={<CommandGuide />} />
      <Route path="/dashboard" element={<Dashboard />} /><Route path="/efetivo" element={<Members />} /><Route path="/antiguidade" element={<Seniority />} /><Route path="/competencias" element={<Competencies />} /><Route path="/horarios" element={<ServiceSlots />} /><Route path="/gerenciar-escala" element={<ScheduleManagement />} /><Route path="/whatsapp" element={<WhatsApp />} /><Route path="/configuracoes" element={<Settings />} /><Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes></div>
  </main></div>;
}

export default function App() {
  return <Routes><Route path="/login" element={<Login />} /><Route path="/*" element={<Layout />} /></Routes>;
}
