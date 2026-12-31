import { useEffect, useMemo, useState } from 'react'
import { collection, deleteDoc, doc, onSnapshot, serverTimestamp, setDoc, updateDoc, writeBatch } from 'firebase/firestore'
import { db, writeAndContinue } from '../firebase'
import { pedidosDeLosUltimosDias } from '../lib/consultas'
import { asegurarNumeroPedido, formatNumeroPedido } from '../lib/pedidoNumero'

const STATUS_LABELS = {
  pending_approval: { label: 'Pendiente de aprobación', tone: 'red' },
  pending: { label: 'Pendiente', tone: 'amber' },
  preparing: { label: 'Preparando', tone: 'blue' },
  listo: { label: 'Listo en cocina', tone: 'green' },
  on_the_way: { label: 'En camino', tone: 'green' },
  delivered: { label: 'Entregado', tone: 'gray' },
  cancelled: { label: 'Cancelado', tone: 'red' },
}

const FACTURA_LABELS = {
  aceptado: { label: 'Facturado', tone: 'green' },
  rechazado: { label: 'Rechazado', tone: 'red' },
}

const ORIGEN_LABELS = {
  salon: { label: 'Salón', tone: 'green' },
  telefono: { label: 'Teléfono', tone: 'blue' },
  'cliente-web': { label: 'Página web', tone: 'amber' },
}

// Umbral por defecto para avisar stock bajo cuando el producto de inventario
// no tiene un "minimo" propio configurado.
const UMBRAL_DEFECTO = 5

export function orderOrigen(order) {
  if (order.origen) return order.origen
  // Pedidos creados antes de que existiera el campo "origen": lo inferimos.
  if (order.mesa) return 'salon'
  if (order.clientAddress) return 'cliente-web'
  return 'telefono'
}

function origenInfo(order) {
  return ORIGEN_LABELS[orderOrigen(order)] ?? { label: 'Desconocido', tone: 'gray' }
}

function statusInfo(status) {
  return STATUS_LABELS[status] ?? { label: status || 'Sin estado', tone: 'gray' }
}

function formatFechaHora(createdAt) {
  if (!createdAt) return '—'
  const date = typeof createdAt === 'number' ? new Date(createdAt) : createdAt?.toDate?.()
  if (!date) return '—'
  return date.toLocaleString('es-CR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function fechaDeCreacion(createdAt) {
  if (!createdAt) return null
  if (typeof createdAt === 'number') return new Date(createdAt)
  return createdAt?.toDate?.() ?? null
}

function capitalizar(texto) {
  return texto.charAt(0).toUpperCase() + texto.slice(1)
}

// Agrupa los pedidos (ya vienen del más nuevo al más viejo) por mes y, dentro
// de cada mes, por día. Cada grupo trae su etiqueta, sus pedidos y su total
// (sin contar los cancelados).
function agruparPorMes(orders) {
  const meses = []
  const mesesPorClave = new Map()

  orders.forEach((order) => {
    const fecha = fechaDeCreacion(order.createdAt)
    const claveMes = fecha
      ? `${fecha.getFullYear()}-${String(fecha.getMonth() + 1).padStart(2, '0')}`
      : 'sin-fecha'

    if (!mesesPorClave.has(claveMes)) {
      const label = fecha
        ? capitalizar(fecha.toLocaleDateString('es-CR', { month: 'long', year: 'numeric' }))
        : 'Sin fecha'
      const mes = { key: `mes-${claveMes}`, label, dias: [], orders: [], total: 0 }
      mesesPorClave.set(claveMes, mes)
      meses.push(mes)
    }
    const mes = mesesPorClave.get(claveMes)
    mes.orders.push(order)

    const claveDia = fecha ? fecha.toDateString() : 'sin-fecha'
    let dia = mes.dias.find((d) => d.clave === claveDia)
    if (!dia) {
      const label = fecha
        ? capitalizar(fecha.toLocaleDateString('es-CR', { weekday: 'long', day: 'numeric', month: 'long' }))
        : 'Sin fecha'
      dia = { key: `dia-${claveDia}`, clave: claveDia, label, orders: [], total: 0 }
      mes.dias.push(dia)
    }
    dia.orders.push(order)

    if (order.status !== 'cancelled') {
      const monto = Number(order.total || 0)
      dia.total += monto
      mes.total += monto
    }
  })

  return meses
}

// Normaliza un teléfono de Costa Rica al formato que necesita wa.me:
// código de país (506) + los 8 dígitos, sin espacios ni guiones. Sin el
// código de país, WhatsApp intenta adivinar el país del número y a veces
// arma un número inválido/recortado (el bug que reportó el cliente).
function normalizeCrPhone(raw) {
  let phone = (raw || '').replace(/[^\d]/g, '')
  if (!phone) return null
  // Ya viene con código de país (506 + 8 dígitos = 11 en total).
  if (phone.length === 11 && phone.startsWith('506')) return phone
  // Caso normal: 8 dígitos locales -> le anteponemos 506.
  if (phone.length === 8) return `506${phone}`
  // Algunos capturan con un 0 pegado adelante por error (08888-1234).
  if (phone.length === 9 && phone.startsWith('0')) return `506${phone.slice(1)}`
  // Cualquier otro largo es un número mal cargado — mejor no armar un
  // link roto que abra el chat de otra persona; se oculta el botón.
  return null
}

function whatsappLink(order) {
  const phone = normalizeCrPhone(order.clientPhone)
  if (!phone) return null
  const message = encodeURIComponent(
    `Hola ${order.clientName || ''}, tu pedido #${order.id.slice(0, 6)} en la chicharronera Los Pirchas está: ${
      statusInfo(order.status).label
    }.`
  )
  return `https://wa.me/${phone}?text=${message}`
}

// Enlace de WhatsApp para mandarle al cliente los datos del comprobante ya
// aceptado (clave, consecutivo, total) — se usa una vez facturado, junto al
// correo automático.
function whatsappFacturaLink(order) {
  const phone = normalizeCrPhone(order.clientPhone)
  if (!phone || !order.facturaClave) return null
  const tipoTexto = order.facturaTipo === 'factura' ? 'Factura electrónica' : 'Tiquete electrónico'
  const message = encodeURIComponent(
    `Hola ${order.clientName || ''}, aquí tenés el comprobante de tu pedido en Los Pirchas.\n\n` +
      `${tipoTexto}\n` +
      `Consecutivo: ${order.facturaConsecutivo}\n` +
      `Clave: ${order.facturaClave}\n` +
      `Total: ${formatColones(order.total)}`
  )
  return `https://wa.me/${phone}?text=${message}`
}

function itemsSummary(order) {
  if (!Array.isArray(order.items) || order.items.length === 0) return '—'
  return order.items.map((i) => `${i.qty}× ${i.nombre}${i.nota ? ` (${i.nota})` : ''}`).join(', ')
}

function paymentBreakdown(order) {
  if (!order.paymentMethod) return '—'

  if (order.paymentMethod === 'dividido' && order.payments) {
    return order.payments.map((p, i) => (
      <div key={i} style={{ fontSize: '11px', marginBottom: '4px' }}>
        <strong>{p.persona}</strong>: {formatColones(p.monto)}
        <div style={{ fontSize: '10px', color: 'var(--ink-400)' }}>
          {p.metodo === 'efectivo' && '💵'}
          {p.metodo === 'tarjeta' && '💳'}
          {p.metodo === 'sinpe' && '📱'} {p.metodo}
        </div>
      </div>
    ))
  }

  if (order.paymentMethod === 'mixto' && order.montos) {
    return (
      <div style={{ fontSize: '11px' }}>
        {order.montos.efectivo > 0 && <div>💵 Efectivo: {formatColones(order.montos.efectivo)}</div>}
        {order.montos.tarjeta > 0 && <div>💳 Tarjeta: {formatColones(order.montos.tarjeta)}</div>}
        {order.montos.sinpe > 0 && <div>📱 SINPE: {formatColones(order.montos.sinpe)}</div>}
      </div>
    )
  }

  const icons = {
    efectivo: '💵',
    tarjeta: '💳',
    sinpe: '📱',
  }

  const icon = icons[order.paymentMethod] || '💰'

  return (
    <div style={{ fontSize: '12px' }}>
      {icon} {order.paymentMethod}
    </div>
  )
}

function serviceLabel(order) {
  if (order.tipo === 'salon') return 'En mesa'
  if (order.tipo === 'llevar') return 'Para llevar'
  if (order.tipo === 'express') return 'Express'
  return null
}

function formatColones(value) {
  return `₡${Number(value ?? 0).toLocaleString('es-CR')}`
}

async function printReceipt(order) {
  try {
    const numeroPedido = await Promise.race([
      asegurarNumeroPedido(order),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Tardó demasiado (10s) — revisá tu conexión o los permisos de Firestore.')), 10000)),
    ])
    const itemsHtml = (order.items || [])
      .map(
        (item) =>
          `<tr><td>${item.qty} × ${item.nombre}</td><td class="price">${formatColones(
            item.precio * item.qty
          )}</td></tr>`
      )
      .join('')
    // Mismo criterio que en la factura electrónica (lib/build-tiquete.js):
    // el cargo de envío express se desglosa como su propia línea, en vez de
    // quedar escondido dentro del total.
    const expressHtml =
      order.envioExpress > 0
        ? `<tr><td>1 × Servicio de entrega express</td><td class="price">${formatColones(order.envioExpress)}</td></tr>`
        : ''

    // Si ya está facturado ante Hacienda, el recibo incluye los datos del
    // comprobante electrónico (clave, consecutivo, resolución) — igual que
    // trae cualquier factura o tiquete electrónico oficial.
    const facturado = order.facturaEstado === 'aceptado' && order.facturaClave
    const facturaHtml = facturado
      ? `
  <div class="factura">
    <p class="meta center"><strong>${order.facturaTipo === 'factura' ? 'Factura' : 'Tiquete'} electrónico</strong></p>
    <p class="meta center">Consecutivo: ${order.facturaConsecutivo || '—'}</p>
    <p class="clave">Clave: ${order.facturaClave}</p>
    <p class="meta center">Autorizada mediante resolución N.° MH-DGT-RES-0027-2024</p>
  </div>`
      : ''

    const html = `<!doctype html>
<html lang="es">
<head>
<meta charset="UTF-8" />
<title>Recibo — Los Pirchas</title>
<style>
  @page { size: 58mm auto; margin: 0; }
  * { box-sizing: border-box; }
  /* 42mm en vez de 48mm: el cabezal de esta impresora en particular
     imprime un área real más angosta que 48mm dentro del rollo de 58mm.
     Pegado a la izquierda (margin: 0) para que los precios no se corten. */
  body { font-family: -apple-system, Arial, sans-serif; color: #000; padding: 3mm 1mm 3mm 1mm; width: 42mm; margin: 0; }
  .center { text-align: center; }
  .logo { width: 100%; display: block; margin: 0 auto 4px; }
  .sub { font-size: 10px; margin-bottom: 8px; }
  .meta { font-size: 10px; margin: 2px 0; }
  .items { margin: 8px 0; padding: 6px 0; border-top: 1px dashed #000; border-bottom: 1px dashed #000; }
  /* Tabla en vez de flexbox: algunos motores de impresión térmica (vía
     AirPrint) no soportan bien CSS Flexbox y simplemente descartan la
     columna de precio sin avisar. */
  .items table, .total table { width: 100%; border-collapse: collapse; }
  .items td { font-size: 11px; padding: 0 0 3px; vertical-align: top; }
  .total td { font-weight: 700; font-size: 13px; padding: 0; }
  td.price { text-align: right; white-space: nowrap; padding-left: 4px; }
  .payment { font-size: 10px; text-align: center; margin-top: 3px; }
  .factura { margin-top: 8px; padding-top: 6px; border-top: 1px dashed #000; }
  .clave { font-size: 8px; text-align: center; word-break: break-all; margin: 2px 0; }
  .gracias { display: flex; align-items: center; justify-content: center; gap: 6px; margin: 10px 0 6px; }
  .gracias img { width: 15mm; height: auto; }
  .gracias span { font-size: 11px; font-style: italic; }
  .iconrow { width: 100%; display: block; margin-top: 6px; }
</style>
</head>
<body>
  <div class="center">
    <img class="logo" src="/receipt/ticket-logo.jpg" alt="Los Pirchas" />
    <p class="sub">Restaurante y Chicharronera</p>
  </div>
  <p class="meta center">${formatNumeroPedido(numeroPedido)} · ${formatFechaHora(order.createdAt)}</p>
  <p class="meta center">${order.clientName || order.mesa || ''}${order.clientPhone ? ' · ' + order.clientPhone : ''}</p>
  ${order.clientAddress ? `<p class="meta center">${order.clientAddress}</p>` : ''}
  <div class="items"><table><tbody>${itemsHtml}${expressHtml}</tbody></table></div>
  <div class="total"><table><tr><td>Total</td><td class="price">${formatColones(order.total)}</td></tr></table></div>
  <p class="payment">Pago: ${order.paymentMethod || '—'}</p>
  ${facturaHtml}
  <div class="gracias">
    <img src="/receipt/ticket-burger.jpg" alt="" />
    <span>¡Gracias por su preferencia!</span>
    <img src="/receipt/ticket-fries.jpg" alt="" />
  </div>
  <img class="iconrow" src="/receipt/ticket-iconrow.png" alt="" />
</body>
</html>`

    // Se imprime desde un iframe invisible dentro de la misma página — no
    // depende de popups, que Safari/Chrome en el celular bloquean.
    const iframeAnterior = document.getElementById('recibo-print-frame')
    if (iframeAnterior) iframeAnterior.remove()

    const iframe = document.createElement('iframe')
    iframe.id = 'recibo-print-frame'
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    iframe.onload = async () => {
      try {
        // Esperamos a que las imágenes (logo, hamburguesa, papas) terminen de
        // cargar, o máximo 1.5s, antes de imprimir; si no, salen en blanco.
        const imgs = Array.from(iframe.contentDocument?.images || [])
        const esperaImagenes = Promise.all(
          imgs.map((img) =>
            img.complete
              ? Promise.resolve()
              : new Promise((resolve) => {
                  img.addEventListener('load', resolve, { once: true })
                  img.addEventListener('error', resolve, { once: true })
                })
          )
        )
        await Promise.race([esperaImagenes, new Promise((resolve) => setTimeout(resolve, 1500))])

        iframe.contentWindow.focus()
        iframe.contentWindow.print()
      } catch (printErr) {
        console.error('Error al imprimir:', printErr)
        alert('No se pudo abrir el diálogo de impresión: ' + printErr.message)
      }
    }
    document.body.appendChild(iframe)
    iframe.srcdoc = html
  } catch (err) {
    console.error('Error preparando el recibo:', err)
    alert('No se pudo preparar el recibo: ' + err.message)
  }
}

// Campos del pedido original que NO se copian a la orden nueva de cada persona:
// son del pedido, del pago, del inventario o de la facturación (esos se
// manejan aparte por orden).
const CAMPOS_NO_COPIABLES = new Set([
  'id', 'items', 'total', 'payments', 'splitPayment', 'mixedPayment', 'montos',
  'paymentMethod', 'envioExpress', 'status', 'mesaAbierta', 'rondas', 'notes',
  'createdAt', 'updatedAt', 'closedAt', 'stockDescontado', 'puntosSumados',
  'grupoCobro', 'numeroPedido', 'cierreId', 'solicitudEliminacion',
])

// Campos de facturación o comprobante (factura*, clave, xml, comprobante…).
const esCampoDeFactura = (campo) => /^factura|clave|comprobante|xml/i.test(campo)

function copiarDatosPedido(order) {
  const datos = {}
  Object.entries(order).forEach(([campo, valor]) => {
    if (valor === undefined) return
    if (CAMPOS_NO_COPIABLES.has(campo) || esCampoDeFactura(campo)) return
    datos[campo] = valor
  })
  return datos
}

// Arma una orden cerrada y cobrada para una persona.
function ordenCobradaPersona(base, pago, numero, grupoId) {
  return {
    ...base,
    clientName: `${base.clientName || 'Pedido'} · ${pago.persona}`,
    status: 'delivered',
    mesaAbierta: false,
    paymentMethod: pago.metodo,
    total: pago.monto,
    items: pago.items,
    splitPayment: false,
    payments: null,
    grupoCobro: grupoId,
    stockDescontado: true,
    rondas: [{
      id: `r${Date.now()}_${numero}`,
      items: pago.items,
      comidaLista: true,
      bebidaLista: true,
      comidaIniciada: true,
      bebidaIniciada: true,
      creadaEn: Date.now(),
    }],
    updatedAt: serverTimestamp(),
    closedAt: serverTimestamp(),
  }
}

// Cobro completo dividido: la primera persona usa la orden existente y cada
// una de las demás recibe una orden nueva, cerrada y cobrada.
async function cobrarDivididoEnOrdenes(order, datosPago) {
  const [primera, ...resto] = datosPago.payments
  const grupoId = `cobro_${Date.now()}`
  const base = copiarDatosPedido(order)
  await writeAndContinue(updateDoc(doc(db, 'orders', order.id), ordenCobradaPersona(base, primera, 0, grupoId)))
  for (let i = 0; i < resto.length; i++) {
    const ref = doc(collection(db, 'orders'))
    await writeAndContinue(setDoc(ref, { ...ordenCobradaPersona(base, resto[i], i + 1, grupoId), createdAt: serverTimestamp() }))
  }
}

// Cobro parcial: cobra a las personas que pagan ahora (cada una con su orden
// cerrada) y deja la orden original abierta solo con lo que falta por cobrar.
async function cobrarParcialDividido(order, datosPago) {
  const grupoId = `cobro_${Date.now()}`
  const base = copiarDatosPedido(order)
  for (let i = 0; i < datosPago.payments.length; i++) {
    const ref = doc(collection(db, 'orders'))
    await writeAndContinue(setDoc(ref, { ...ordenCobradaPersona(base, datosPago.payments[i], i + 1, grupoId), createdAt: serverTimestamp() }))
  }
  await writeAndContinue(updateDoc(doc(db, 'orders', order.id), {
    items: datosPago.pendientes.items,
    total: datosPago.pendientes.total,
    stockDescontado: true,
    updatedAt: serverTimestamp(),
  }))
}

export default function OrdersTable({ onConnectionChange, isAdmin }) {
  const [orders, setOrders] = useState([])
  const [menuItems, setMenuItems] = useState([])
  const [inventoryItems, setInventoryItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [busyId, setBusyId] = useState(null)
  const [facturandoId, setFacturandoId] = useState(null)
  const [reenviandoId, setReenviandoId] = useState(null)
  const [facturaModalOrder, setFacturaModalOrder] = useState(null)
  const [cobroOrder, setCobroOrder] = useState(null)
  // Meses y días abiertos. Si son null, se abren solo el mes y el día más recientes.
  // Cuántos días de historial se muestran; se amplía con el botón de abajo.
  const [dias, setDias] = useState(7)
  const [openMonths, setOpenMonths] = useState(null)
  const [openDays, setOpenDays] = useState(null)

  const meses = useMemo(() => agruparPorMes(orders), [orders])
  const primerMes = meses[0]?.key ?? null
  const primerDia = meses[0]?.dias[0]?.key ?? null

  const isMonthOpen = (key) => (openMonths === null ? key === primerMes : openMonths.has(key))
  const isDayOpen = (key) => (openDays === null ? key === primerDia : openDays.has(key))

  const alternarClave = (prev, claveInicial, clave) => {
    const actual = prev === null ? new Set(claveInicial ? [claveInicial] : []) : new Set(prev)
    if (actual.has(clave)) actual.delete(clave)
    else actual.add(clave)
    return actual
  }
  const toggleMonth = (key) => setOpenMonths((prev) => alternarClave(prev, primerMes, key))
  const toggleDay = (key) => setOpenDays((prev) => alternarClave(prev, primerDia, key))

  useEffect(() => {
    const q = pedidosDeLosUltimosDias(dias)
    const unsub = onSnapshot(
      q,
      (snapshot) => {
        setOrders(snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })))
        setLoading(false)
        onConnectionChange?.(true)
      },
      (err) => {
        console.error(err)
        setError(err.message)
        setLoading(false)
        onConnectionChange?.(false)
      }
    )
    return () => unsub()
  }, [onConnectionChange, dias])

  // Se usan para saber qué descontar del inventario cuando se entrega un pedido.
  useEffect(() => {
    const unsub = onSnapshot(collection(db, 'Menu'), (snap) => {
      setMenuItems(snap.docs.map((d) => ({ id: d.id, ...d.data() })))
    })
    return () => unsub()
  }, [])

  useEffect(() => {
    const unsub = onSnapshot(collection(db, 'inventario'), (snap) => {
      setInventoryItems(snap.docs.map((d) => ({ id: d.id, ...d.data() })))
    })
    return () => unsub()
  }, [])

  // Recorre los platos del pedido, busca su receta en el menú y arma un solo
  // batch que descuenta del inventario lo que corresponda. Devuelve la lista
  // de productos que quedaron en 5 unidades o menos (o por debajo de su
  // "minimo" propio) para avisarle al usuario al momento.
  const descontarInventario = async (order) => {
    if (!Array.isArray(order.items) || order.items.length === 0) return []

    const totalesPorProducto = new Map() // inventarioId -> cantidad a restar
    order.items.forEach((item) => {
      const plato = menuItems.find((m) => m.nombre === item.nombre)
      const receta = plato?.receta
      if (!Array.isArray(receta) || receta.length === 0) return
      receta.forEach((ing) => {
        if (!ing.inventarioId || !Number(ing.cantidad)) return
        const usado = Number(ing.cantidad) * Number(item.qty || 1)
        totalesPorProducto.set(ing.inventarioId, (totalesPorProducto.get(ing.inventarioId) || 0) + usado)
      })
    })

    if (totalesPorProducto.size === 0) return []

    const batch = writeBatch(db)
    const avisos = []
    totalesPorProducto.forEach((cantidadUsada, inventarioId) => {
      const invItem = inventoryItems.find((i) => i.id === inventarioId)
      if (!invItem) return
      const nuevaCantidad = Math.max(0, Number(invItem.cantidad || 0) - cantidadUsada)
      batch.update(doc(db, 'inventario', inventarioId), { cantidad: nuevaCantidad })
      const umbral = invItem.minimo != null ? Number(invItem.minimo) : UMBRAL_DEFECTO
      if (nuevaCantidad <= umbral) {
        avisos.push(`${invItem.nombre}: quedan ${nuevaCantidad} ${invItem.unidad || 'unidades'}`)
      }
    })
    await batch.commit()
    return avisos
  }

  const setStatus = async (orderId, newStatus) => {
    setBusyId(orderId)
    try {
      const order = orders.find((o) => o.id === orderId)
      // Solo se descuenta inventario la primera vez que un pedido pasa a
      // "Entregado" — así evitamos restar dos veces si se toca el botón otra vez.
      // Cancelar libera la mesa. "Entregado" libera los cupos de llevar y express
      // que ya tienen método de pago; lo demás sigue abierto hasta que se cobre.
      const liberaCupo = newStatus === 'cancelled' || (newStatus === 'delivered' && order?.tipo !== 'salon' && !!order?.paymentMethod)
      const debeDescontar = newStatus === 'delivered' && order?.status !== 'delivered' && !order?.stockDescontado
      let avisos = []
      if (debeDescontar) {
        avisos = await descontarInventario(order)
      }
      await writeAndContinue(
        updateDoc(doc(db, 'orders', orderId), {
          status: newStatus,
          ...(liberaCupo ? { mesaAbierta: false } : {}),
          ...(debeDescontar ? { stockDescontado: true } : {}),
        })
      )
      if (avisos.length > 0) {
        alert('⚠️ Pocas existencias tras este pedido:\n' + avisos.join('\n'))
      }
    } catch (err) {
      console.error(err)
      alert('No se pudo actualizar el pedido: ' + err.message)
    } finally {
      setBusyId(null)
    }
  }

  const removeOrder = async (order) => {
    const label = order.clientName || order.mesa || order.id.slice(0, 6)
    if (!window.confirm(`¿Eliminar el pedido de "${label}"? Esto no se puede deshacer.`)) return
    setBusyId(order.id)
    try {
      await writeAndContinue(deleteDoc(doc(db, 'orders', order.id)))
    } catch (err) {
      console.error(err)
      alert('No se pudo eliminar el pedido: ' + err.message)
    } finally {
      setBusyId(null)
    }
  }

  // Los usuarios invitados no pueden borrar pedidos — en cambio, dejan una
  // nota explicando por qué se debería eliminar, para que un admin lo revise
  // y lo elimine de verdad si corresponde.
  const requestDeletion = async (order) => {
    const nota = window.prompt('¿Por qué se debería eliminar este pedido? (esto le llega al administrador)')
    if (nota === null || !nota.trim()) return
    setBusyId(order.id)
    try {
      await writeAndContinue(
        updateDoc(doc(db, 'orders', order.id), {
          solicitudEliminacion: { nota: nota.trim(), fecha: new Date().toISOString() },
        })
      )
    } catch (err) {
      console.error(err)
      alert('No se pudo guardar la nota: ' + err.message)
    } finally {
      setBusyId(null)
    }
  }

  const facturarOrder = (order) => {
    if (order.facturaEstado === 'aceptado') return
    setFacturaModalOrder(order)
  }

  // Cobrar/cerrar un pedido con método de pago (y, si corresponde, dividido
  // entre varias personas). "datosPago" viene armado por CobroModal.
  // "envioExpress" es el cargo adicional opcional de un pedido express; se
  // suma al total guardado para que Cierre de caja refleje lo cobrado.
  const confirmarCobro = async (order, datosPago) => {
    setCobroOrder(null)
    setBusyId(order.id)
    try {
      const debeDescontar = order.status !== 'delivered' && !order.stockDescontado
      let avisos = []
      if (debeDescontar) {
        avisos = await descontarInventario(order)
      }
      const { envioExpress, ...restoDatosPago } = datosPago
      const dividido = restoDatosPago.splitPayment && Array.isArray(restoDatosPago.payments) && restoDatosPago.payments.length > 1

      if (restoDatosPago.pendientes) {
        // Cobro parcial: la orden sigue abierta con lo que falta por cobrar.
        await cobrarParcialDividido(order, restoDatosPago)
      } else if (dividido) {
        // El cargo express ya va dentro de los items de cada persona.
        await cobrarDivididoEnOrdenes(order, restoDatosPago)
      } else {
        await writeAndContinue(
          updateDoc(doc(db, 'orders', order.id), {
            status: 'delivered',
            ...restoDatosPago,
            ...(debeDescontar ? { stockDescontado: true } : {}),
            ...(envioExpress ? { envioExpress, total: order.total + envioExpress } : {}),
            // Si el pedido tenía un cupo asignado en el plano de Salón, lo
            // liberamos al cobrarlo para que desaparezca del plano.
            mesaAbierta: false,
          })
        )
      }
      if (avisos.length > 0) {
        alert('⚠️ Pocas existencias tras este pedido:\n' + avisos.join('\n'))
      }
    } catch (err) {
      console.error(err)
      alert('No se pudo cobrar el pedido: ' + err.message)
    } finally {
      setBusyId(null)
    }
  }

  const confirmarFactura = async (order, datosCliente) => {
    setFacturaModalOrder(null)
    setFacturandoId(order.id)
    try {
      if (Object.keys(datosCliente).length > 0) {
        await writeAndContinue(updateDoc(doc(db, 'orders', order.id), datosCliente))
      }
      const res = await fetch('/api/facturar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: order.id }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error + (data.motivo ? `: ${data.motivo}` : ''))
      }
      alert(
        `Comprobante aceptado por Hacienda.\nClave: ${data.clave}` +
          (datosCliente.clientEmail ? (data.correoEnviado ? '\nSe envió por correo.' : '\nNo se pudo enviar el correo.') : '')
      )
    } catch (err) {
      console.error(err)
      alert('No se pudo facturar el pedido: ' + err.message)
    } finally {
      setFacturandoId(null)
    }
  }

  // Reenvía por correo el mismo comprobante que ya se mandó al facturar.
  const reenviarCorreo = async (order) => {
    setReenviandoId(order.id)
    try {
      const res = await fetch('/api/reenviar-correo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: order.id }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error + (data.motivo ? `: ${data.motivo}` : ''))
      }
      alert('Correo reenviado correctamente.')
    } catch (err) {
      console.error(err)
      alert('No se pudo reenviar el correo: ' + err.message)
    } finally {
      setReenviandoId(null)
    }
  }

  // Una fila de pedido con todas sus acciones. Se usa dentro de cada día.
  const renderOrderRow = (order) => {
    const status = statusInfo(order.status)
    const origen = origenInfo(order)
    const link = whatsappLink(order)
    const factura = order.facturaEstado ? FACTURA_LABELS[order.facturaEstado] : null
    const linkFactura = whatsappFacturaLink(order)
    return (
      <tr key={order.id}>
        <td data-label="Cliente">
          {order.clientName || order.clientId || '—'}
          {order.aparatoTipo && (
            <div className="order-sub mono">
              Web: {order.aparatoTipo} {order.aparatoId?.slice(0, 8)}
            </div>
          )}
        </td>
        <td data-label="Pagos" style={{ fontSize: '11px' }}>
          {paymentBreakdown(order)}
          {order.numeroPedido && <div className="order-sub mono">{formatNumeroPedido(order.numeroPedido)}</div>}
          {order.mesero && <div className="order-sub mono">Mesero: {order.mesero}</div>}
        </td>
        <td data-label="Mesa">{order.mesa ? order.mesa : '—'}</td>
        <td data-label="Restaurante">{order.restaurantName || order.restaurantId || '—'}</td>
        <td className="order-items" data-label="Pedido">{itemsSummary(order)}</td>
        <td data-label="Estado">
          <span className={`badge badge--${status.tone}`}>{status.label}</span>
          {factura && (
            <div className="order-sub">
              <span className={`badge badge--${factura.tone}`}>{factura.label}</span>
            </div>
          )}
          {order.cierreId && (
            <div className="order-sub">
              <span className="badge badge--gray">En caja cerrada</span>
            </div>
          )}
          {order.solicitudEliminacion && (
            <div className="order-sub" title={order.solicitudEliminacion.nota}>
              <span className="badge badge--red">Piden eliminar</span>
            </div>
          )}
        </td>
        <td data-label="Canal">
          <span className={`badge badge--${origen.tone}`}>{origen.label}</span>
        </td>
        <td className="mono" data-label="Fecha">{formatFechaHora(order.createdAt)}</td>
        <td data-label="Contacto">
          {order.mesa ? (
            <span className="badge badge--gray">{serviceLabel(order)}</span>
          ) : link ? (
            <a className="wa-button" href={link} target="_blank" rel="noreferrer">
              Notificar
            </a>
          ) : (
            <span className="wa-button wa-button--disabled">Sin teléfono</span>
          )}
        </td>
        <td data-label="Acciones">
          <div className="order-actions">
            {order.status === 'pending_approval' && (
              <button
                type="button"
                className="action-btn action-btn--green"
                disabled={busyId === order.id}
                onClick={() => setStatus(order.id, 'pending')}
              >
                ✔️ Aprobar pedido
              </button>
            )}
            {order.status !== 'pending_approval' && order.status !== 'preparing' && order.status !== 'listo' && (
              <button
                type="button"
                className="action-btn action-btn--blue"
                disabled={busyId === order.id}
                onClick={() => setStatus(order.id, 'preparing')}
              >
                Preparando
              </button>
            )}
            {order.status !== 'pending_approval' && order.status !== 'delivered' && (
              <button
                type="button"
                className="action-btn action-btn--green"
                disabled={busyId === order.id}
                onClick={() => setStatus(order.id, 'delivered')}
              >
                Entregado
              </button>
            )}
            {order.status !== 'pending_approval' && order.status !== 'cancelled' && (
              <button
                type="button"
                className="action-btn action-btn--purple"
                disabled={busyId === order.id}
                onClick={() => setCobroOrder(order)}
              >
                💳 Cobrar
              </button>
            )}
            {order.status !== 'cancelled' && (
              <button
                type="button"
                className="action-btn action-btn--amber"
                disabled={busyId === order.id}
                onClick={() => setStatus(order.id, 'cancelled')}
              >
                Cancelar
              </button>
            )}
            <button
              type="button"
              className="action-btn action-btn--purple"
              disabled={facturandoId === order.id || order.facturaEstado === 'aceptado'}
              onClick={() => facturarOrder(order)}
            >
              {facturandoId === order.id
                ? 'Facturando…'
                : order.facturaEstado === 'aceptado'
                ? 'Facturado ✔️'
                : 'Facturar'}
            </button>
            <button type="button" className="action-btn action-btn--blue" onClick={() => printReceipt(order)}>
              🖨️ Imprimir
            </button>
            {linkFactura && (
              <a className="action-btn action-btn--green" href={linkFactura} target="_blank" rel="noreferrer">
                📱 Comprobante WhatsApp
              </a>
            )}
            {order.facturaEstado === 'aceptado' && order.clientEmail && (
              <button
                type="button"
                className="action-btn action-btn--blue"
                disabled={reenviandoId === order.id}
                onClick={() => reenviarCorreo(order)}
              >
                {reenviandoId === order.id ? 'Enviando…' : '✉️ Reenviar correo'}
              </button>
            )}
            {isAdmin ? (
              <button
                type="button"
                className="action-btn action-btn--red"
                disabled={busyId === order.id}
                onClick={() => removeOrder(order)}
              >
                Eliminar
              </button>
            ) : (
              <button
                type="button"
                className="action-btn action-btn--red"
                disabled={busyId === order.id || !!order.solicitudEliminacion}
                onClick={() => requestDeletion(order)}
              >
                {order.solicitudEliminacion ? 'Ya avisaste' : 'Anular con nota'}
              </button>
            )}
          </div>
        </td>
      </tr>
    )
  }

  if (loading) {
    return <div className="panel panel--empty">Cargando pedidos…</div>
  }

  if (error) {
    return (
      <div className="panel panel--empty">
        <p>No se pudo leer la colección "orders".</p>
        <p className="panel__hint mono">{error}</p>
      </div>
    )
  }

  if (orders.length === 0) {
    return (
      <div className="panel panel--empty">
        <p>Todavía no hay pedidos en Firestore.</p>
        <p className="panel__hint">
          En cuanto se cree un documento en la colección <span className="mono">orders</span>, va a aparecer
          aquí automáticamente.
        </p>
        <button type="button" className="btn-secondary" style={{ marginTop: '10px' }} onClick={() => setDias((d) => d + 30)}>
          Ver pedidos más viejos (ahora: últimos {dias} días)
        </button>
      </div>
    )
  }

  return (
    <div className="panel" style={{ padding: '10px' }}>
      <ul className="cash-history">
        {meses.map((mes) => {
          const abiertoMes = isMonthOpen(mes.key)
          return (
            <li key={mes.key} className="cash-history__item">
              <button type="button" className="cash-history__row" onClick={() => toggleMonth(mes.key)}>
                <span>{mes.label}</span>
                <span className="mono">{mes.orders.length} pedido(s)</span>
                <span className="mono">{formatColones(mes.total)}</span>
                <span>{abiertoMes ? '▲' : '▼'}</span>
              </button>
              {abiertoMes && (
                <ul className="cash-history" style={{ marginTop: '6px', paddingLeft: '8px' }}>
                  {mes.dias.map((dia) => {
                    const abiertoDia = isDayOpen(dia.key)
                    return (
                      <li key={dia.key} className="cash-history__item">
                        <button type="button" className="cash-history__row" onClick={() => toggleDay(dia.key)}>
                          <span>{dia.label}</span>
                          <span className="mono">{dia.orders.length} pedido(s)</span>
                          <span className="mono">{formatColones(dia.total)}</span>
                          <span>{abiertoDia ? '▲' : '▼'}</span>
                        </button>
                        {abiertoDia && (
                          <div className="cash-history__detail">
                            <div style={{ overflowX: 'auto' }}>
                              <table className="orders-table">
                                <colgroup>
                                  <col className="col-cliente" />
                                  <col className="col-pagos" />
                                  <col className="col-mesa" />
                                  <col className="col-restaurante" />
                                  <col className="col-pedido" />
                                  <col className="col-estado" />
                                  <col className="col-canal" />
                                  <col className="col-hora" />
                                  <col className="col-contacto" />
                                  <col className="col-acciones" />
                                </colgroup>
                                <thead>
                                  <tr>
                                    <th>Cliente</th>
                                    <th>Pagos</th>
                                    <th>Mesa</th>
                                    <th>Restaurante</th>
                                    <th>Pedido</th>
                                    <th>Estado</th>
                                    <th>Canal</th>
                                    <th>Fecha</th>
                                    <th>Contacto</th>
                                    <th>Acciones</th>
                                  </tr>
                                </thead>
                                <tbody>{dia.orders.map(renderOrderRow)}</tbody>
                              </table>
                            </div>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </li>
          )
        })}
      </ul>

      <button type="button" className="btn-secondary" style={{ marginTop: '10px' }} onClick={() => setDias((d) => d + 30)}>
        Ver pedidos más viejos (ahora: últimos {dias} días)
      </button>

      {facturaModalOrder && (
        <FacturaModal
          order={facturaModalOrder}
          onCancel={() => setFacturaModalOrder(null)}
          onConfirm={(datos) => confirmarFactura(facturaModalOrder, datos)}
        />
      )}
      {cobroOrder && (
        <CobroModal
          order={cobroOrder}
          onCancel={() => setCobroOrder(null)}
          onConfirm={(datosPago) => confirmarCobro(cobroOrder, datosPago)}
        />
      )}
    </div>
  )
}

// Formulario para completar los datos del cliente antes de facturar. Todos
// los campos son opcionales — sin cédula sale Tiquete en vez de Factura.
function FacturaModal({ order, onCancel, onConfirm }) {
  const [form, setForm] = useState({
    nombre: order.clientName || '',
    cedula: order.clientCedula || '',
    cedulaTipo: order.clientCedulaTipo || '01',
    correo: order.clientEmail || '',
    direccion: order.clientAddress || '',
    telefono: order.clientPhone || '',
  })

  const set = (campo) => (e) => setForm((f) => ({ ...f, [campo]: e.target.value }))

  const handleSubmit = (e) => {
    e.preventDefault()
    const datos = {
      ...(form.nombre.trim() ? { clientName: form.nombre.trim() } : {}),
      ...(form.cedula.trim() ? { clientCedula: form.cedula.trim(), clientCedulaTipo: form.cedulaTipo } : {}),
      ...(form.correo.trim() ? { clientEmail: form.correo.trim() } : {}),
      ...(form.direccion.trim() ? { clientAddress: form.direccion.trim() } : {}),
      ...(form.telefono.trim() ? { clientPhone: form.telefono.trim() } : {}),
    }
    onConfirm(datos)
  }

  return (
    <div className="modal-overlay">
      <div className="modal-card">
        <h3>Datos para el comprobante</h3>
        <p className="dish-form__hint">
          Todos son opcionales. Con cédula se emite Factura completa (si no, Tiquete) — elegí bien el
          tipo (Física/Jurídica/DIMEX/NITE) o Hacienda puede rechazarla. Con correo se manda por
          email; con teléfono, además podés mandarlo por WhatsApp.
        </p>
        <form onSubmit={handleSubmit} className="dish-form">
          <label>
            Nombre del cliente
            <input value={form.nombre} onChange={set('nombre')} placeholder="Opcional" />
          </label>
          <label>
            Cédula
            <input value={form.cedula} onChange={set('cedula')} placeholder="Opcional — para Factura completa" />
          </label>
          <label>
            Tipo de identificación
            <select value={form.cedulaTipo} onChange={set('cedulaTipo')}>
              <option value="01">Física</option>
              <option value="02">Jurídica</option>
              <option value="03">DIMEX (residencia extranjera)</option>
              <option value="04">NITE</option>
            </select>
          </label>
          <label>
            Correo electrónico
            <input
              type="email"
              value={form.correo}
              onChange={set('correo')}
              placeholder="Opcional — para mandarlo por email"
            />
          </label>
          <label>
            Dirección
            <input value={form.direccion} onChange={set('direccion')} placeholder="Opcional" />
          </label>
          <label>
            Teléfono (WhatsApp)
            <input value={form.telefono} onChange={set('telefono')} placeholder="Opcional — 8888-8888" />
          </label>
          <div className="dish-form__actions">
            <button type="button" className="btn-secondary" onClick={onCancel}>
              Cancelar
            </button>
            <button type="submit" className="btn-primary">
              Facturar
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// Colores por persona para distinguir a simple vista quién paga qué —
// mismos colores que usa la app de meseros, para que sea consistente.
const PERSONA_COLORS = ['#d9391f', '#3f9868', '#2b6cb0', '#a83279', '#b58900', '#6b46c1', '#0f9b8e', '#c2410c']
const PAGO_OPTIONS = [
  { key: 'efectivo', label: 'Efectivo' },
  { key: 'sinpe', label: 'SINPE' },
  { key: 'tarjeta', label: 'Tarjeta' },
]
// Costo adicional opcional por entrega express, elegido a la hora de cobrar.
const EXPRESS_FEE_OPTIONS = [0, 500, 1000, 1500, 2000, 2500]

// Modal de cobro: cobrar todo junto con un método de pago, pago mixto, o
// dividir la cuenta asignando cada plato a una persona específica (igual que
// en la app de meseros) y elegir el método de pago de cada una por separado.
function CobroModal({ order, onCancel, onConfirm }) {
  const items = order.items || []
  const isExpress = order.tipo === 'express'
  const [modo, setModo] = useState('junto') // 'junto' | 'mixto' | 'dividir'
  const [paymentMethod, setPaymentMethod] = useState('efectivo')
  const [expressFees, setExpressFees] = useState([])
  const [montoEfectivo, setMontoEfectivo] = useState('')
  const [montoTarjeta, setMontoTarjeta] = useState('')
  const [montoSinpe, setMontoSinpe] = useState('')
  const [personas, setPersonas] = useState([
    { id: 1, metodo: 'efectivo' },
    { id: 2, metodo: 'efectivo' },
  ])
  const [personaSeq, setPersonaSeq] = useState(2)
  const [activePersonaId, setActivePersonaId] = useState(1)
  const [assignments, setAssignments] = useState({})
  // Quiénes pagan ahora (por si se van algunos antes de cobrar).
  const [personasAPagar, setPersonasAPagar] = useState(new Set(personas.map((p) => p.id)))

  const getAssignments = (nombre, qty) => {
    const arr = (assignments[nombre] || []).slice(0, qty)
    while (arr.length < qty) arr.push(null)
    return arr
  }

  const expressFee = expressFees.reduce((sum, fee) => sum + fee, 0)
  const toggleExpressFee = (fee) => {
    setExpressFees((prev) => (prev.includes(fee) ? prev.filter((f) => f !== fee) : [...prev, fee]))
  }

  const totalACobrar = order.total + expressFee

  const sumaMixta = (Number(montoEfectivo) || 0) + (Number(montoTarjeta) || 0) + (Number(montoSinpe) || 0)
  const faltanteMixto = totalACobrar - sumaMixta

  // El cargo express se reparte solo entre las personas que pagan ahora.
  const feeShareDe = (pagan) => (pagan.size > 0 ? Math.round(expressFee / pagan.size) : 0)

  const personaTotal = (personaId, pagan = personasAPagar) => {
    let total = 0
    items.forEach((it) => {
      getAssignments(it.nombre, it.qty).forEach((pid) => {
        if (pid === personaId) total += it.precio
      })
    })
    if (expressFee > 0 && pagan.has(personaId)) total += feeShareDe(pagan)
    return total
  }

  const unassignedCount = () => {
    let count = 0
    items.forEach((it) => {
      getAssignments(it.nombre, it.qty).forEach((pid) => {
        if (pid === null) count++
      })
    })
    return count
  }

  const addPersona = () => {
    if (personas.length >= 8) return
    const seq = personaSeq + 1
    const nuevaPersona = { id: seq, metodo: 'efectivo' }
    setPersonas([...personas, nuevaPersona])
    setPersonaSeq(seq)
    setActivePersonaId(seq)
    setPersonasAPagar(new Set([...personasAPagar, seq]))
  }

  const removePersona = (id) => {
    if (personas.length <= 2) return
    const nuevasAssignments = {}
    Object.keys(assignments).forEach((nombre) => {
      nuevasAssignments[nombre] = assignments[nombre].map((pid) => (pid === id ? null : pid))
    })
    const nuevasPersonas = personas.filter((p) => p.id !== id)
    setAssignments(nuevasAssignments)
    setPersonas(nuevasPersonas)
    setPersonasAPagar(new Set([...personasAPagar].filter((pid) => pid !== id)))
    if (activePersonaId === id) setActivePersonaId(nuevasPersonas[0].id)
  }

  const setPersonaMetodo = (id, metodo) => {
    setPersonas(personas.map((p) => (p.id === id ? { ...p, metodo } : p)))
  }

  const assignUnit = (nombre, qty, idx) => {
    const arr = getAssignments(nombre, qty)
    arr[idx] = arr[idx] === activePersonaId ? null : activePersonaId
    setAssignments({ ...assignments, [nombre]: arr })
  }

  const togglePersonaAPagar = (personaId) => {
    const nueva = new Set(personasAPagar)
    if (nueva.has(personaId)) {
      nueva.delete(personaId)
    } else {
      nueva.add(personaId)
    }
    setPersonasAPagar(nueva)
  }

  const restantes = unassignedCount()
  const totalAPagarAhora = personas
    .filter((p) => personasAPagar.has(p.id))
    .reduce((sum, p) => sum + personaTotal(p.id), 0)

  // "soloId": cobra únicamente a esa persona (las demás quedan pendientes en
  // la mesa). Sin "soloId" se cobra a todas las marcadas en "pagan ahora".
  const handleConfirmDividir = (soloId) => {
    const pagan = soloId != null ? new Set([soloId]) : personasAPagar
    const feeShare = feeShareDe(pagan)
    if (pagan.size === 0) {
      alert('Seleccioná al menos una persona para cobrar')
      return
    }
    const totalAhora = personas
      .filter((p) => pagan.has(p.id))
      .reduce((sum, p) => sum + personaTotal(p.id, pagan), 0)
    if (totalAhora <= 0) {
      alert('La persona que va a pagar no tiene platos asignados')
      return
    }

    const payments = personas
      .filter((p) => pagan.has(p.id))
      .map((p) => {
        const monto = personaTotal(p.id, pagan)
        const itemsPersona = items
          .map((it) => {
            const qty = getAssignments(it.nombre, it.qty).filter((pid) => pid === p.id).length
            return qty > 0 ? { nombre: it.nombre, precio: it.precio, qty } : null
          })
          .filter(Boolean)
        if (feeShare > 0) itemsPersona.push({ nombre: 'Envío express', precio: feeShare, qty: 1 })
        const personaIdx = personas.findIndex((x) => x.id === p.id)
        return { persona: `Persona ${personaIdx + 1}`, metodo: p.metodo, monto, items: itemsPersona }
      })
      .filter((p) => p.monto > 0)

    // Lo que no se cobra ahora queda en la orden original: los platos de las
    // personas que no pagan y también los que todavía no se asignaron a nadie.
    const pendientesItems = items
      .map((it) => {
        const qty = getAssignments(it.nombre, it.qty).filter((pid) => pid === null || !pagan.has(pid)).length
        return qty > 0 ? { nombre: it.nombre, precio: it.precio, qty } : null
      })
      .filter(Boolean)
    const pendientes = pendientesItems.length > 0
      ? {
          items: pendientesItems,
          total: pendientesItems.reduce((sum, it) => sum + it.precio * it.qty, 0),
        }
      : null

    onConfirm({ paymentMethod: 'dividido', splitPayment: true, payments, envioExpress: expressFee || null, pendientes })
  }

  const handleConfirmMixto = () => {
    if (faltanteMixto !== 0) return
    const montos = {
      efectivo: Number(montoEfectivo) || 0,
      tarjeta: Number(montoTarjeta) || 0,
      sinpe: Number(montoSinpe) || 0,
    }
    onConfirm({ paymentMethod: 'mixto', mixedPayment: true, montos, envioExpress: expressFee || null })
  }

  return (
    <div className="modal-overlay">
      <div className="modal-card">
        <h3>Cobrar {order.mesa ? `Mesa ${order.mesa}` : order.clientName || 'pedido'}</h3>
        <p className="dish-form__hint">Total: {formatColones(order.total)}</p>

        {isExpress && (
          <div className="pay-row" style={{ marginTop: 4 }}>
            <span className="dish-form__hint" style={{ width: '100%' }}>
              Cobro adicional por express (podés marcar varias)
            </span>
            {EXPRESS_FEE_OPTIONS.map((fee) =>
              fee === 0 ? (
                <button
                  key={fee}
                  type="button"
                  className={`pay-chip ${expressFees.length === 0 ? 'active' : ''}`}
                  onClick={() => setExpressFees([])}
                >
                  Sin cargo
                </button>
              ) : (
                <button
                  key={fee}
                  type="button"
                  className={`pay-chip ${expressFees.includes(fee) ? 'active' : ''}`}
                  onClick={() => toggleExpressFee(fee)}
                >
                  {formatColones(fee)}
                </button>
              )
            )}
            {expressFee > 0 && (
              <span className="dish-form__hint" style={{ width: '100%' }}>
                Total del cargo: {formatColones(expressFee)}
              </span>
            )}
          </div>
        )}

        <div className="split-toggle">
          <button type="button" className={modo === 'junto' ? 'active' : ''} onClick={() => setModo('junto')}>
            Cobrar todo junto
          </button>
          <button type="button" className={modo === 'mixto' ? 'active' : ''} onClick={() => setModo('mixto')}>
            Pago mixto
          </button>
          <button type="button" className={modo === 'dividir' ? 'active' : ''} onClick={() => setModo('dividir')}>
            Dividir entre varios
          </button>
        </div>

        {modo === 'junto' ? (
          <>
            <div className="pay-row">
              {PAGO_OPTIONS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  className={`pay-chip ${paymentMethod === p.key ? 'active' : ''}`}
                  onClick={() => setPaymentMethod(p.key)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="dish-form__actions">
              <button type="button" className="btn-secondary" onClick={onCancel}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => onConfirm({ paymentMethod, envioExpress: expressFee || null })}
              >
                Cobrar {formatColones(totalACobrar)}
              </button>
            </div>
          </>
        ) : modo === 'mixto' ? (
          <>
            <div className="dish-form" style={{ marginTop: 4 }}>
              <label>
                Efectivo
                <input
                  type="number"
                  inputMode="numeric"
                  min="0"
                  value={montoEfectivo}
                  onChange={(e) => setMontoEfectivo(e.target.value)}
                  placeholder="0"
                />
              </label>
              <label>
                Tarjeta
                <input
                  type="number"
                  inputMode="numeric"
                  min="0"
                  value={montoTarjeta}
                  onChange={(e) => setMontoTarjeta(e.target.value)}
                  placeholder="0"
                />
              </label>
              <label>
                SINPE
                <input
                  type="number"
                  inputMode="numeric"
                  min="0"
                  value={montoSinpe}
                  onChange={(e) => setMontoSinpe(e.target.value)}
                  placeholder="0"
                />
              </label>
            </div>
            <p className="dish-form__hint">
              Suma: {formatColones(sumaMixta)} de {formatColones(totalACobrar)}
              {faltanteMixto > 0 && ` — falta ${formatColones(faltanteMixto)}`}
              {faltanteMixto < 0 && ` — sobra ${formatColones(-faltanteMixto)}`}
              {faltanteMixto === 0 && ' — ✓ cuadra'}
            </p>
            <div className="dish-form__actions">
              <button type="button" className="btn-secondary" onClick={onCancel}>
                Cancelar
              </button>
              <button type="button" className="btn-primary" disabled={faltanteMixto !== 0} onClick={handleConfirmMixto}>
                Cobrar {formatColones(totalACobrar)}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="split-hint">Elegí quién paga y tocá los platos que le tocan a esa persona.</p>

            <div className="split-personas-selector">
              <p className="split-hint" style={{ fontSize: 12, marginBottom: 8 }}>
                👉 Toca las personas que se van a pagar AHORA (los demás quedan sin cobrar):
              </p>
              <div className="split-personas-checkout">
                {personas.map((p, idx) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`persona-checkout ${personasAPagar.has(p.id) ? 'selected' : 'deselected'}`}
                    onClick={() => togglePersonaAPagar(p.id)}
                  >
                    <span className="p-checkbox">{personasAPagar.has(p.id) ? '✓' : ' '}</span>
                    <span className="p-name">
                      <span className="p-dot" style={{ background: PERSONA_COLORS[idx % PERSONA_COLORS.length] }} />
                      Persona {idx + 1}
                    </span>
                    <span className="p-total">{formatColones(personaTotal(p.id))}</span>
                  </button>
                ))}
              </div>
              <p className="split-hint" style={{ fontSize: 12, marginTop: 8, color: '#666' }}>
                💰 Total a cobrar ahora: <strong>{formatColones(totalAPagarAhora)}</strong>
              </p>
            </div>

            <div className="split-personas">
              {personas.map((p, idx) => (
                <button
                  key={p.id}
                  type="button"
                  className={`persona-chip ${activePersonaId === p.id ? 'active' : ''}`}
                  onClick={() => setActivePersonaId(p.id)}
                >
                  {personas.length > 2 && (
                    <span
                      className="persona-chip__remove"
                      onClick={(e) => {
                        e.stopPropagation()
                        removePersona(p.id)
                      }}
                    >
                      ✕
                    </span>
                  )}
                  <span className="p-name">
                    <span className="p-dot" style={{ background: PERSONA_COLORS[idx % PERSONA_COLORS.length] }} />
                    Persona {idx + 1}
                  </span>
                  <span className="p-total">{formatColones(personaTotal(p.id))}</span>
                </button>
              ))}
              <button type="button" className="persona-add" onClick={addPersona}>
                + Persona
              </button>
            </div>

            {restantes > 0 && (
              <p className="split-warning">
                ⚠️ {restantes} unidad{restantes === 1 ? '' : 'es'} sin asignar: quedan pendientes en la mesa
              </p>
            )}

            {items.map((it) => {
              const arr = getAssignments(it.nombre, it.qty)
              return (
                <div key={it.nombre} className="split-item">
                  <div className="split-item__head">
                    <span className="name">{it.nombre}</span>
                    <span className="price">{formatColones(it.precio)} c/u</span>
                  </div>
                  <div className="unit-chips">
                    {arr.map((pid, idx) => {
                      const pIdx = personas.findIndex((p) => p.id === pid)
                      const color = pIdx >= 0 ? PERSONA_COLORS[pIdx % PERSONA_COLORS.length] : undefined
                      return (
                        <button
                          key={idx}
                          type="button"
                          className={`unit-chip ${pid !== null ? 'assigned' : ''}`}
                          style={pid !== null ? { background: color } : undefined}
                          onClick={() => assignUnit(it.nombre, it.qty, idx)}
                        >
                          {pIdx >= 0 ? pIdx + 1 : '–'}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            })}

            <div className="split-summary">
              <div className="section-title" style={{ marginTop: 14 }}>
                Método de pago por persona
              </div>
              {personas.map((p, idx) => (
                <div key={p.id} className="persona-pay">
                  <div className="persona-pay__row">
                    <span className="persona-pay__name">
                      <span className="p-dot" style={{ background: PERSONA_COLORS[idx % PERSONA_COLORS.length] }} />
                      Persona {idx + 1}
                    </span>
                    <span className="persona-pay__total">{formatColones(personaTotal(p.id))}</span>
                  </div>
                  <div className="pay-row">
                    {PAGO_OPTIONS.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        className={`pay-chip ${p.metodo === opt.key ? 'active' : ''}`}
                        onClick={() => setPersonaMetodo(p.id, opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ width: '100%', marginTop: 8 }}
                    disabled={personaTotal(p.id, new Set([p.id])) <= 0}
                    onClick={() => handleConfirmDividir(p.id)}
                  >
                    Cobrar solo a Persona {idx + 1} · {formatColones(personaTotal(p.id, new Set([p.id])))}
                  </button>
                </div>
              ))}
            </div>

            <div className="dish-form__actions">
              <button type="button" className="btn-secondary" onClick={onCancel}>
                Cancelar
              </button>
              <button type="button" className="btn-primary" disabled={totalAPagarAhora <= 0} onClick={() => handleConfirmDividir()}>
                Cobrar a todos los marcados {formatColones(totalAPagarAhora)}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
