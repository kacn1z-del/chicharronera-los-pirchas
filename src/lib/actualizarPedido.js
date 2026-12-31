import { doc, runTransaction, writeBatch } from 'firebase/firestore'
import { db, writeAndContinue } from '../firebase'

// Cambia un pedido partiendo SIEMPRE de lo último que hay en el servidor.
// Cocina, bebidas y meseros escriben la misma lista de rondas; si cada uno
// partiera de su copia local, al tocar a la vez uno borraría lo del otro.
// "cambiar" recibe el pedido actual y un escritor con update().
// Sin conexión no hay forma de leer el servidor: se usa la copia local y el
// cambio queda en cola.
export async function actualizarPedido(pedidoLocal, cambiar) {
  const ref = doc(db, 'orders', pedidoLocal.id)
  if (!navigator.onLine) {
    const batch = writeBatch(db)
    cambiar(pedidoLocal, batch, ref)
    return writeAndContinue(batch.commit())
  }
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      if (!snap.exists()) throw new Error('Este pedido ya no existe')
      cambiar({ id: snap.id, ...snap.data() }, tx, ref)
    })
  } catch (err) {
    // El servidor no deja leer (cuota agotada o mala señal): se guarda a partir
    // de la copia local, para no detener la cocina.
    if (!['resource-exhausted', 'unavailable', 'deadline-exceeded'].includes(err.code)) throw err
    const batch = writeBatch(db)
    cambiar(pedidoLocal, batch, ref)
    return writeAndContinue(batch.commit())
  }
  return { queued: false }
}
