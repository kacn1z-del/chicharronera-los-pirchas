import { normalizarTexto } from './categoriasBebida'

export function telefonoLocal(raw) {
  const digitos = String(raw || '').replace(/\D/g, '')
  return digitos.length >= 8 ? digitos.slice(-8) : null
}

const esVenta = (o) => o.status !== 'cancelled' && o.status !== 'pending_approval' && !o.mesaAbierta

// Una cuenta dividida son varias órdenes: se cuenta como un solo pedido.
const claveDePedido = (o) => o.grupoCobro || o.id

// Ventas ya cobradas por mesero. "Ana", "ana " y "ANA" son la misma persona.
export function ventasPorMesero(orders) {
  const meseros = new Map()
  orders
    .filter((o) => esVenta(o) && normalizarTexto(o.mesero))
    .forEach((o) => {
      const clave = normalizarTexto(o.mesero)
      const m = meseros.get(clave) || { nombre: o.mesero.trim(), pedidos: new Set(), total: 0 }
      m.pedidos.add(claveDePedido(o))
      m.total += Number(o.total || 0)
      meseros.set(clave, m)
    })
  return [...meseros.values()]
    .map((m) => ({ nombre: m.nombre, pedidos: m.pedidos.size, total: m.total, promedio: Math.round(m.total / m.pedidos.size) }))
    .sort((a, b) => b.total - a.total)
}

export const esPedidoWeb = (o) => o.origen === 'cliente-web' || !!o.aparatoId

// Pedidos de la página agrupados por aparato. Los anteriores a este cambio no
// traen aparato: se agrupan por teléfono y, si tampoco hay, quedan sueltos.
export function pedidosWebPorCliente(orders) {
  const clientes = new Map()
  orders.filter(esPedidoWeb).forEach((o) => {
    const telefono = telefonoLocal(o.clientPhone)
    const clave = o.aparatoId ? `aparato_${o.aparatoId}` : telefono ? `tel_${telefono}` : o.id
    const c = clientes.get(clave) || {
      clave, aparatoId: o.aparatoId || null, aparatoTipo: o.aparatoTipo || null,
      nombres: new Set(), telefonos: new Set(), pedidos: 0, aprobados: 0, cancelados: 0, sinAprobar: 0,
    }
    if (o.clientName) c.nombres.add(o.clientName.trim())
    if (telefono) c.telefonos.add(telefono)
    c.pedidos += 1
    if (o.status === 'cancelled') c.cancelados += 1
    else if (o.status === 'pending_approval') c.sinAprobar += 1
    else c.aprobados += 1
    clientes.set(clave, c)
  })
  return [...clientes.values()]
    .map((c) => ({
      ...c,
      nombres: [...c.nombres],
      telefonos: [...c.telefonos],
      // Señal para revisar, no una prueba: varios nombres en un mismo aparato, o
      // varios pedidos sin que se aprobara ninguno.
      sospechoso: c.nombres.size > 1 || (c.aprobados === 0 && c.pedidos > 1),
    }))
    .sort((a, b) => b.sospechoso - a.sospechoso || b.pedidos - a.pedidos)
}
