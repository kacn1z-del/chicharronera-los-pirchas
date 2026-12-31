import { collection, orderBy, query, Timestamp, where } from 'firebase/firestore'
import { db } from '../firebase'

// Firebase cobra (y limita por día) cada documento leído. Escuchar TODA la
// colección "orders" lee el historial completo cada vez que se abre una
// pantalla, así que cada una pide solo lo que muestra.

export function pedidosDesde(fecha) {
  return query(collection(db, 'orders'), where('createdAt', '>=', Timestamp.fromDate(fecha)), orderBy('createdAt', 'desc'))
}

export function pedidosDeLosUltimosDias(dias) {
  const desde = new Date()
  desde.setHours(0, 0, 0, 0)
  desde.setDate(desde.getDate() - (dias - 1))
  return pedidosDesde(desde)
}

// Lo que cocina y bebidas tienen por preparar.
export function pedidosPorPreparar() {
  return query(collection(db, 'orders'), where('status', 'in', ['pending', 'preparing']))
}
