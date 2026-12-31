import { useEffect, useState } from 'react'
import { collection, getCountFromServer } from 'firebase/firestore'
import { db } from './firebase'
import { useAuth } from './hooks/useAuth'
import useNewOrderSound from './hooks/useNewOrderSound'
import LoginScreen from './components/LoginScreen'
import Sidebar from './components/Sidebar'
import TopBar from './components/TopBar'
import MetricCard from './components/MetricCard'
import OrdersTable from './components/OrdersTable'
import RestaurantsPanel from './components/RestaurantsPanel'
import RidersPanel from './components/RidersPanel'
import UsersPanel from './components/UsersPanel'
import MenuImportPanel from './components/MenuImportPanel'
import CategoryOrderEditor from './components/CategoryOrderEditor'
import MenuEditor from './components/MenuEditor'
import InventoryPanel from './components/InventoryPanel'
import LowStockBanner from './components/LowStockBanner'
import FloorPlanPanel from './components/FloorPlanPanel'
import CashClosingPanel from './components/CashClosingPanel'
import TopProductsChart from './components/TopProductsChart'
import PhoneOrderPanel from './components/PhoneOrderPanel'
import EstadisticasPanel from './components/EstadisticasPanel'
import StaffPanel from './components/StaffPanel'
import CocinaView from './components/CocinaView'
import BebidasView from './components/BebidasView'
import InstallPrompt from './components/InstallPrompt'
import './App.css'

function useCollectionCount(name) {
  const [count, setCount] = useState(null)
  useEffect(() => {
    // Cuenta en el servidor: no descarga (ni gasta lecturas de) cada documento.
    getCountFromServer(collection(db, name))
      .then((res) => setCount(res.data().count))
      .catch(() => setCount(null))
  }, [name])
  return count
}

export default function App() {
  const { user, role, nombre, loading, isAdmin, isCocina, isBebidas, logout } = useAuth()
  const [section, setSection] = useState('resumen')
  const [firestoreConnected, setFirestoreConnected] = useState(true)
  const [browserOnline, setBrowserOnline] = useState(navigator.onLine)
  const [showPhoneOrder, setShowPhoneOrder] = useState(false)

  useNewOrderSound(!!user && !!role)

  useEffect(() => {
    const goOnline = () => setBrowserOnline(true)
    const goOffline = () => setBrowserOnline(false)
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [])

  const connected = browserOnline && firestoreConnected

  const ordersCount = useCollectionCount('orders')
  const restaurantsCount = useCollectionCount('restaurants')
  const usersCount = useCollectionCount('users')

  if (loading) {
    return <div className="login-screen"><p style={{ color: '#fbf4ea' }}>Cargando…</p></div>
  }

  if (!user || !role) {
    return (
      <>
        <InstallPrompt appName="Pirchas Admin" />
        <LoginScreen />
      </>
    )
  }

  const debugInfo = `DEBUG: user=${user?.uid?.slice(0, 8)}... role=${role} isAdmin=${isAdmin} isCocina=${isCocina} isBebidas=${isBebidas}`
  console.log(debugInfo)

  if (isCocina) {
    return (
      <>
        <InstallPrompt appName="Pirchas Admin" />
        <CocinaView nombre={nombre} onLogout={logout} />
      </>
    )
  }

  if (isBebidas) {
    return (
      <>
        <InstallPrompt appName="Pirchas Admin" />
        <BebidasView nombre={nombre} onLogout={logout} />
      </>
    )
  }

  const activeSection = (section === 'equipo' || section === 'estadisticas') && !isAdmin ? 'resumen' : section

  return (
    <div className="app-shell">
      <InstallPrompt appName="Pirchas Admin" />
      <div className="canopy canopy--one" aria-hidden="true" />
      <div className="canopy canopy--two" aria-hidden="true" />

      <Sidebar
        active={activeSection}
        onNavigate={setSection}
        isAdmin={isAdmin}
        nombre={nombre}
        onLogout={logout}
      />

      <div className="app-main">
        <TopBar section={activeSection} connected={connected} nombre={nombre} onLogout={logout} />

        <LowStockBanner />

        <main className="app-content">
          {activeSection === 'resumen' && (
            <>
              <div className="metrics-grid">
                <MetricCard
                  label="Pedidos totales"
                  value={ordersCount ?? '—'}
                  hint="Documentos en la colección orders"
                />
                <MetricCard
                  label="Restaurantes"
                  value={restaurantsCount ?? '—'}
                  hint="Locales registrados"
                  tone="mint"
                />
                <MetricCard
                  label="Usuarios"
                  value={usersCount ?? '—'}
                  hint="Clientes registrados"
                  tone="amber"
                />
              </div>

              <section className="section-block">
                <h2 className="section-block__title">Pedidos recientes</h2>
                <OrdersTable onConnectionChange={setFirestoreConnected} isAdmin={isAdmin} />
              </section>
            </>
          )}

          {activeSection === 'salon' && (
            <section className="section-block">
              <h2 className="section-block__title">Distribución del salón</h2>
              <FloorPlanPanel />
            </section>
          )}

          {activeSection === 'pedidos' && (
            <section className="section-block">
              <div className="section-block__head">
                <h2 className="section-block__title">Todos los pedidos</h2>
                <button className="btn-primary" onClick={() => setShowPhoneOrder((v) => !v)}>
                  {showPhoneOrder ? 'Cancelar' : '+ Pedido telefónico'}
                </button>
              </div>
              {showPhoneOrder && (
                <PhoneOrderPanel
                  onCreated={() => setShowPhoneOrder(false)}
                  onCancel={() => setShowPhoneOrder(false)}
                />
              )}
              <OrdersTable onConnectionChange={setFirestoreConnected} isAdmin={isAdmin} />
            </section>
          )}

          {activeSection === 'caja' && (
            <section className="section-block">
              <h2 className="section-block__title">Cierre de caja y estadísticas</h2>
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))',
                gap: '24px',
                marginTop: '16px'
              }}>
                <CashClosingPanel />
                <TopProductsChart />
              </div>
            </section>
          )}

          {activeSection === 'restaurantes' && (
            <section className="section-block">
              <h2 className="section-block__title">Restaurantes registrados</h2>
              <RestaurantsPanel />
            </section>
          )}

          {activeSection === 'repartidores' && (
            <section className="section-block">
              <h2 className="section-block__title">Repartidores en línea</h2>
              <RidersPanel />
            </section>
          )}

          {activeSection === 'usuarios' && (
            <section className="section-block">
              <h2 className="section-block__title">Usuarios registrados</h2>
              <UsersPanel />
            </section>
          )}

          {activeSection === 'menu' && (
            <section className="section-block">
              <h2 className="section-block__title">Administrar menú</h2>
              {!isAdmin && (
                <p className="readonly-banner">
                  Modo solo lectura — pedile a un administrador que haga cambios en el menú.
                </p>
              )}
              {isAdmin && <MenuImportPanel />}
              {isAdmin && <div style={{ height: '20px' }} />}
              {isAdmin && <CategoryOrderEditor />}
              {isAdmin && <div style={{ height: '20px' }} />}
              <MenuEditor isAdmin={isAdmin} />
            </section>
          )}

          {activeSection === 'inventario' && (
            <section className="section-block">
              <h2 className="section-block__title">Inventario de productos</h2>
              {!isAdmin && (
                <p className="readonly-banner">
                  Modo solo lectura — pedile a un administrador que haga cambios en el inventario.
                </p>
              )}
              <InventoryPanel isAdmin={isAdmin} />
            </section>
          )}

          {activeSection === 'estadisticas' && isAdmin && <EstadisticasPanel />}

          {activeSection === 'equipo' && isAdmin && (
            <section className="section-block">
              <h2 className="section-block__title">Usuarios del equipo</h2>
              <StaffPanel />
            </section>
          )}
        </main>
      </div>
    </div>
  )
}
