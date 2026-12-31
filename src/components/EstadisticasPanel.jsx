import { useEffect, useMemo, useState } from 'react'
import { collection, deleteDoc, doc, getDocs, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { db } from '../firebase'
import { pedidosDeLosUltimosDias } from '../lib/consultas'
import { pedidosWebPorCliente, ventasPorMesero } from '../lib/estadisticas'

const PERIODOS = [
  { dias: 1, label: 'Hoy' },
  { dias: 7, label: '7 días' },
  { dias: 30, label: '30 días' },
]

const colones = (v) => `₡${Number(v ?? 0).toLocaleString('es-CR')}`

const recordados = new Map() // días -> { fecha, lista }

async function leerPedidos(dias) {
  const previo = recordados.get(dias)
  if (previo && Date.now() - previo.fecha < 5 * 60000) return previo.lista
  const snap = await getDocs(pedidosDeLosUltimosDias(dias))
  const lista = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
  recordados.set(dias, { fecha: Date.now(), lista })
  return lista
}

export default function EstadisticasPanel() {
  const [dias, setDias] = useState(7)
  const [orders, setOrders] = useState(null)
  const [bloqueos, setBloqueos] = useState([])
  const [error, setError] = useState(null)

  // Se lee una vez y se recuerda 5 minutos: escuchar en vivo gastaría lecturas
  // sin que haga falta para una estadística.
  useEffect(() => {
    let vigente = true
    setOrders(null)
    leerPedidos(dias)
      .then((lista) => vigente && setOrders(lista))
      .catch((err) => vigente && setError(err.message))
    return () => {
      vigente = false
    }
  }, [dias])

  useEffect(
    () => onSnapshot(collection(db, 'bloqueos'), (snap) => setBloqueos(snap.docs.map((d) => ({ id: d.id, ...d.data() }))), (err) => setError(err.message)),
    []
  )

  const meseros = useMemo(() => ventasPorMesero(orders || []), [orders])
  const clientes = useMemo(() => pedidosWebPorCliente(orders || []), [orders])
  const bloqueados = useMemo(() => new Set(bloqueos.map((b) => b.id)), [bloqueos])

  // Se bloquea el aparato y también los teléfonos que usó. Sin aparato
  // registrado (pedidos viejos), solo los teléfonos.
  const clavesDe = (c) => [c.aparatoId && `aparato_${c.aparatoId}`, ...c.telefonos.map((t) => `tel_${t}`)].filter(Boolean)

  const bloquear = async (c) => {
    const claves = clavesDe(c)
    const quien = c.nombres.join(', ') || 'este cliente'
    if (!window.confirm(`¿Bloquear a ${quien}? No va a poder pedir desde la página con ${c.aparatoId ? 'ese aparato ni ' : ''}ese teléfono.`)) return
    try {
      await Promise.all(claves.map((k) => setDoc(doc(db, 'bloqueos', k), { nombres: c.nombres, creado: serverTimestamp() })))
    } catch (err) {
      alert('No se pudo bloquear: ' + err.message)
    }
  }

  const desbloquear = async (b) => {
    if (!window.confirm('¿Quitar este bloqueo?')) return
    try {
      await deleteDoc(doc(db, 'bloqueos', b.id))
    } catch (err) {
      alert('No se pudo quitar: ' + err.message)
    }
  }

  return (
    <>
      <div className="pay-row" style={{ marginBottom: '16px' }}>
        {PERIODOS.map((p) => (
          <button key={p.dias} type="button" className={`pay-chip ${dias === p.dias ? 'active' : ''}`} onClick={() => setDias(p.dias)}>
            {p.label}
          </button>
        ))}
      </div>

      {error && <p className="form-error">No se pudo leer la información: {error}</p>}
      {!orders && !error && <div className="panel panel--empty">Cargando…</div>}

      {orders && (
        <>
          <section className="section-block">
            <h2 className="section-block__title">Ventas por mesero</h2>
            <p className="panel-hint">Solo cuentas ya cobradas. Una cuenta dividida cuenta como un pedido.</p>
            <div className="panel">
              {meseros.length === 0 ? (
                <p style={{ padding: '20px', textAlign: 'center' }}>No hay ventas de meseros en estos días.</p>
              ) : (
                <table className="orders-table">
                  <thead>
                    <tr><th>Mesero</th><th>Pedidos</th><th>Total vendido</th><th>Promedio por pedido</th></tr>
                  </thead>
                  <tbody>
                    {meseros.map((m) => (
                      <tr key={m.nombre}>
                        <td data-label="Mesero">{m.nombre}</td>
                        <td data-label="Pedidos" className="mono">{m.pedidos}</td>
                        <td data-label="Total vendido" className="mono">{colones(m.total)}</td>
                        <td data-label="Promedio" className="mono">{colones(m.promedio)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="section-block">
            <h2 className="section-block__title">Pedidos desde la página</h2>
            <p className="panel-hint">
              Cada fila es un aparato. "Revisar" quiere decir que usó varios nombres o que hizo varios pedidos y ninguno
              se aprobó; no prueba que sean falsos.
            </p>
            <div className="panel">
              {clientes.length === 0 ? (
                <p style={{ padding: '20px', textAlign: 'center' }}>No hay pedidos de la página en estos días.</p>
              ) : (
                <table className="orders-table">
                  <thead>
                    <tr><th>Nombres que usó</th><th>Teléfonos</th><th>Aparato</th><th>Pedidos</th><th>Acciones</th></tr>
                  </thead>
                  <tbody>
                    {clientes.map((c) => {
                      const claves = clavesDe(c)
                      const bloqueado = claves.some((k) => bloqueados.has(k))
                      return (
                        <tr key={c.clave}>
                          <td data-label="Nombres que usó">
                            {c.nombres.join(', ') || '—'}
                            {c.sospechoso && <div className="order-sub"><span className="badge badge--amber">Revisar</span></div>}
                          </td>
                          <td data-label="Teléfonos" className="mono">{c.telefonos.join(', ') || '—'}</td>
                          <td data-label="Aparato">
                            {c.aparatoTipo || 'Sin registrar'}
                            {c.aparatoId && <div className="order-sub mono">{c.aparatoId.slice(0, 8)}</div>}
                          </td>
                          <td data-label="Pedidos">
                            {c.pedidos}
                            <div className="order-sub">
                              {c.aprobados} aprobados · {c.cancelados} cancelados · {c.sinAprobar} sin aprobar
                            </div>
                          </td>
                          <td data-label="Acciones">
                            {bloqueado ? (
                              <span className="badge badge--red">Bloqueado</span>
                            ) : claves.length > 0 ? (
                              <button type="button" className="action-btn action-btn--red" onClick={() => bloquear(c)}>
                                Bloquear
                              </button>
                            ) : '—'}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </>
      )}

      {bloqueos.length > 0 && (
        <section className="section-block">
          <h2 className="section-block__title">Bloqueados</h2>
          <div className="panel">
            <table className="orders-table">
              <thead>
                <tr><th>Qué</th><th>Nombres</th><th>Acciones</th></tr>
              </thead>
              <tbody>
                {bloqueos.map((b) => (
                  <tr key={b.id}>
                    <td data-label="Qué" className="mono">
                      {b.id.startsWith('tel_') ? `Teléfono ${b.id.slice(4)}` : `Aparato ${b.id.slice(8, 16)}`}
                    </td>
                    <td data-label="Nombres">{(b.nombres || []).join(', ') || '—'}</td>
                    <td data-label="Acciones">
                      <button type="button" className="btn-secondary" onClick={() => desbloquear(b)}>Quitar bloqueo</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  )
}
