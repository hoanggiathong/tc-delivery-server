const mongoose = require('mongoose')
const bcrypt = require('bcryptjs')
const { randomBytes } = require('node:crypto')

async function createAccount() {
  const username = process.argv[2] || 'dieuhanhxe'
  if (!/^[a-zA-Z0-9_]{4,32}$/.test(username)) throw new Error('Tên đăng nhập không hợp lệ.')
  if (!process.env.MONGODB_URI) throw new Error('Thiếu MONGODB_URI.')
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false })
  const users = mongoose.connection.collection('users')
  if (await users.findOne({ username }, { projection: { _id: 1 } })) {
    throw new Error('Tên đăng nhập đã tồn tại.')
  }
  const password = randomBytes(18).toString('base64url')
  const now = new Date()
  await users.insertOne({
    username, password: await bcrypt.hash(password, 12), name: 'Điều hành xe',
    role: 'vehicle_dispatch', selectedRouteId: null, additionalInformationProductConfig: [],
    createdAt: now, updatedAt: now,
  })
  console.log('Tên đăng nhập:', username)
  console.log('Mật khẩu:', password)
}
createAccount().catch(error => {
  console.error(error.code === 11000 ? 'Tên đăng nhập đã tồn tại.' : error.message)
  process.exitCode = 1
}).finally(() => mongoose.disconnect())
