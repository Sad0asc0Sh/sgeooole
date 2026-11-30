import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Input,
  Dropdown,
  Select,
  Space,
  Switch,
  Tag,
  Modal,
  message,
  Checkbox,
  Upload,
  Radio,
} from 'antd'
import ResponsiveTable from '../../components/ResponsiveTable'
import {
  PlusOutlined,
  SearchOutlined,
  ExportOutlined,
  DownOutlined,
  MoreOutlined,
  ImportOutlined,
  DeleteOutlined,
  EditOutlined,
  InboxOutlined,
  FieldTimeOutlined,
  CheckCircleOutlined,
  StopOutlined,
} from '@ant-design/icons'
import { Link } from 'react-router-dom'
import api from '../../api'
import { useCategoryStore } from '../../stores'
import JalaliDateTimePicker from '../../components/JalaliDateTimePicker'
import { PERMISSIONS } from '../../rbac/permissions'
import { useCan } from '../../rbac/useCan'
import S3AdminImage from '../../components/S3AdminImage'
import PageHeader from '../../components/ui/PageHeader'
import { calculateDiscountPricing } from '../../utils/promotionPricing'
import { formatCurrency, formatNumber } from '../../utils/formatters'

const { Dragger } = Upload
const CSV_DIRECT_UPLOAD_LIMIT_BYTES = 900 * 1024
const CSV_CHUNK_MAX_BYTES = 700 * 1024
const CSV_CHUNK_RETRY_COUNT = 3
const CSV_IMPORT_MESSAGE_KEY = 'csv-import-progress'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const isNonEmptyRow = (row = {}) =>
  Object.values(row).some((value) => String(value ?? '').trim() !== '')

const normalizeCsvHeader = (header) =>
  String(header || '')
    .replace(/\uFEFF/g, '')
    .trim()

const escapeCsvValue = (value) => {
  const str = String(value ?? '')
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

const csvSerializeRow = (headers, row) =>
  headers.map((header) => escapeCsvValue(row?.[header] ?? '')).join(',')

const csvSerialize = (headers, rows) => {
  const lines = [headers.map(escapeCsvValue).join(',')]
  rows.forEach((row) => {
    lines.push(csvSerializeRow(headers, row))
  })
  return lines.join('\n')
}

const parseCsvText = (text = '') => {
  const matrix = []
  const parseErrors = []

  // Auto-detect delimiter from the first non-empty line
  const firstLine = text.split(/[\r\n]+/)[0] || ''
  let commaCount = 0
  let semiCount = 0
  let tabCount = 0
  let inQ = false
  for (let i = 0; i < firstLine.length; i++) {
    const c = firstLine[i]
    if (c === '"') inQ = !inQ
    if (!inQ) {
      if (c === ',') commaCount++
      else if (c === ';') semiCount++
      else if (c === '\t') tabCount++
    }
  }
  const delimiter =
    semiCount > commaCount && semiCount >= tabCount
      ? ';'
      : tabCount > commaCount && tabCount > semiCount
        ? '\t'
        : ','

  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const char = text[i]

    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }

    if (char === '"') {
      inQuotes = true
    } else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      matrix.push(row)
      row = []
      field = ''
    } else if (char === '\r') {
      // Ignore \r and let \n close the row.
    } else {
      field += char
    }
  }

  if (inQuotes) {
    parseErrors.push({ row: matrix.length + 1, message: 'Unclosed quoted field in CSV' })
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field)
    matrix.push(row)
  }

  if (matrix.length === 0) {
    return { headers: [], rows: [], parseErrors }
  }

  const headers = matrix[0].map(normalizeCsvHeader).filter(Boolean)
  if (!headers.length) {
    parseErrors.push({ row: 1, message: 'CSV header is missing or invalid' })
    return { headers: [], rows: [], parseErrors }
  }

  const rows = []
  for (let i = 1; i < matrix.length; i++) {
    const rawRow = matrix[i]
    const rowObject = {}
    headers.forEach((header, idx) => {
      rowObject[header] = String(rawRow[idx] ?? '').trim()
    })

    if (isNonEmptyRow(rowObject)) {
      rows.push(rowObject)
    }
  }

  return { headers, rows, parseErrors }
}

const buildCsvChunks = (rows, headers, maxChunkBytes = CSV_CHUNK_MAX_BYTES) => {
  const normalizedRows = rows.map((row) =>
    headers.reduce((acc, header) => {
      acc[header] = row?.[header] ?? ''
      return acc
    }, {}),
  )

  const chunks = []
  let currentChunkRows = []
  let currentChunkSize = 0

  normalizedRows.forEach((row) => {
    const rowCsv = csvSerializeRow(headers, row)
    const rowSize = new Blob([`${rowCsv}\n`]).size

    if (currentChunkRows.length > 0 && currentChunkSize + rowSize > maxChunkBytes) {
      chunks.push(currentChunkRows)
      currentChunkRows = [row]
      currentChunkSize = rowSize
      return
    }

    currentChunkRows.push(row)
    currentChunkSize += rowSize
  })

  if (currentChunkRows.length > 0) {
    chunks.push(currentChunkRows)
  }

  return chunks
}

function ProductsList({ mode }) {
 const { can } = useCan()
 const searchDebounceRef = useRef(null)
 const dynamicDebounceTimersRef = useRef({})
  const scrollContainerRef = useRef(null)

  const canCreate = can(PERMISSIONS.PRODUCT_CREATE)
  const canUpdate = can(PERMISSIONS.PRODUCT_UPDATE)
  const canDelete = can(PERMISSIONS.PRODUCT_DELETE)
  const canImport = can(PERMISSIONS.PRODUCT_IMPORT)
  const canExport = can(PERMISSIONS.PRODUCT_EXPORT)

  const [products, setProducts] = useState([])
  const [loading, setLoading] = useState(false)
  const [selectedRowKeys, setSelectedRowKeys] = useState([])
  const [filters, setFilters] = useState({
    search: '',
    searchField: 'all',
    category: null,
    status: null,
    productType: '',
    promo: null,
  })
  const [includeChildren, setIncludeChildren] = useState(true)
  const [pagination, setPagination] = useState({
    current: 1,
    pageSize: 50,
    total: 0,
  })
  const [dynamicFilters, setDynamicFilters] = useState({})
  const [dynamicInputValues, setDynamicInputValues] = useState({})
  const [importModalVisible, setImportModalVisible] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [importUpdateMode, setImportUpdateMode] = useState(false)
  const [importCurrency, setImportCurrency] = useState('toman')
  const [timerModalVisible, setTimerModalVisible] = useState(false)
  const [specialOfferEndTime, setSpecialOfferEndTime] = useState('')
  const [flashTimerModalVisible, setFlashTimerModalVisible] = useState(false)
  const [flashDealEndTime, setFlashDealEndTime] = useState('')

  const categories = useCategoryStore((state) => state.categoriesFlat)
  const categoriesLoading = useCategoryStore((state) => state.loading)
  const fetchCategoriesTree = useCategoryStore((state) => state.fetchCategoriesTree)

  const clearAllDynamicTimers = () => {
    Object.values(dynamicDebounceTimersRef.current).forEach((timerId) => clearTimeout(timerId))
    dynamicDebounceTimersRef.current = {}
  }

  const resetDynamicFilters = () => {
    clearAllDynamicTimers()
    setDynamicFilters({})
    setDynamicInputValues({})
  }

  const handleDynamicSelectChange = (propName, value) => {
    setDynamicFilters((prev) => {
      const next = { ...prev }
      if (value === undefined || value === null || value === '') {
        delete next[propName]
      } else {
        next[propName] = value
      }
      return next
    })
  }

  const commitDynamicInput = (propName, rawValue) => {
    if (dynamicDebounceTimersRef.current[propName]) {
      clearTimeout(dynamicDebounceTimersRef.current[propName])
      delete dynamicDebounceTimersRef.current[propName]
    }
    const normalized = String(rawValue ?? '').trim()
    setDynamicFilters((prev) => {
      const hadKey = Object.prototype.hasOwnProperty.call(prev, propName)
      if (!normalized) {
        if (!hadKey) return prev
        const next = { ...prev }
        delete next[propName]
        return next
      }
      if (prev[propName] === normalized) return prev
      return { ...prev, [propName]: normalized }
    })
  }

  const handleDynamicInputChange = (propName, value) => {
    setDynamicInputValues((prev) => ({ ...prev, [propName]: value }))
    if (dynamicDebounceTimersRef.current[propName]) {
      clearTimeout(dynamicDebounceTimersRef.current[propName])
    }
    dynamicDebounceTimersRef.current[propName] = setTimeout(() => {
      commitDynamicInput(propName, value)
    }, 400)
  }

  const filterableProperties = useMemo(() => {
    if (!filters.category || !Array.isArray(categories)) return []
    const selectedCategory = categories.find((c) => c._id === filters.category)
    if (!Array.isArray(selectedCategory?.properties)) return []
    return selectedCategory.properties.filter(
      (prop) => prop && prop.isFilterable && typeof prop.name === 'string' && prop.name.trim() !== '',
    )
  }, [categories, filters.category])

  useEffect(() => {
    return () => {
      clearAllDynamicTimers()
    }
  }, [])

  useEffect(() => {
    if (!categories || categories.length === 0) {
      fetchCategoriesTree()
    }
  }, [categories, fetchCategoriesTree])

  useEffect(() => {
    const onFocus = () => fetchCategoriesTree()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [fetchCategoriesTree])

  useEffect(() => {
    if (!filters.category || !Array.isArray(categories) || categories.length === 0) return
    const stillExists = categories.some((c) => c._id === filters.category)
    if (!stillExists) {
      setFilters((prev) => ({ ...prev, category: null }))
      resetDynamicFilters()
    }
  }, [categories, filters.category])

  const fetchProducts = async (page = pagination.current, pageSize = pagination.pageSize) => {
    setLoading(true)
    try {
      const params = new URLSearchParams()
      params.set('page', String(page))
      params.set('limit', String(pageSize))
      params.set('sort', '-createdAt')
      params.set(
        'fields',
        'name,sku,price,stock,isActive,images,_id,category,productType,variants,isFlashDeal,flashDealEndTime,isSpecialOffer,specialOfferEndTime,discount',
      )
      // ✅ FIX: Get raw prices for admin panel (without discount calculation)
      params.set('skipDiscount', 'true')

      // Add Dynamic Filters
      Object.keys(dynamicFilters).forEach((key) => {
        const value = dynamicFilters[key]
        const normalizedValue = typeof value === 'string' ? value.trim() : value
        if (normalizedValue !== undefined && normalizedValue !== null && normalizedValue !== '') {
          params.append(`properties[${key}]`, String(normalizedValue))
        }
      })

      if (filters.search) {
        params.set('search', filters.search)
        if (filters.searchField && filters.searchField !== 'all') {
          params.set('searchField', filters.searchField)
        }
      }
      if (filters.category) {
        params.set('category', filters.category)
        if (includeChildren) {
          params.set('includeChildren', 'true')
        }
      }
      if (filters.status) {
        if (filters.status === 'active') {
          params.set('isActive[eq]', 'true')
        } else if (filters.status === 'inactive') {
          params.set('includeInactive', 'true')
          params.set('isActive[eq]', 'false')
        }
      }

      // Product type filter (simple / variable)
      if (mode === 'variable') {
        // legacy route: فقط محصولات متغیر
        params.set('productType', 'variable')
      } else if (filters.productType) {
        params.set('productType', filters.productType)
      }

      if (filters.promo === 'special') {
        params.set('isSpecialOffer', 'true')
      } else if (filters.promo === 'flash') {
        params.set('isFlashDeal', 'true')
      }

      const res = await api.get('/products', { params })
      const list = res?.data?.data || []
      const pg = res?.data?.pagination
      setProducts(list)
      if (pg) {
        setPagination({
          current: pg.currentPage || page,
          pageSize: pg.itemsPerPage || pageSize,
          total: pg.totalItems || list.length,
        })
      }
    } catch (err) {
      message.error(err?.message || 'خطا در دریافت لیست محصولات')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchProducts(1, pagination.pageSize)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, filters.category, filters.status, filters.productType, filters.promo, includeChildren, dynamicFilters])

  const handleBulkDelete = () => {
    if (!canDelete) {
      message.error('شما مجوز حذف محصول را ندارید.')
      return
    }

    if (selectedRowKeys.length === 0) {
      message.warning('هیچ محصولی انتخاب نشده است')
      return
    }

    Modal.confirm({
      title: 'حذف گروهی محصولات',
      content: `آیا از حذف ${selectedRowKeys.length} محصول انتخاب شده مطمئن هستید؟ این عملیات قابل بازگشت نیست.`,
      okText: 'حذف محصولات انتخاب‌شده',
      cancelText: 'انصراف',
      okType: 'danger',
      onOk: async () => {
        try {
          const res = await api.post('/products/bulk-delete', { ids: selectedRowKeys })
          setSelectedRowKeys([])
          fetchProducts()
          message.success(res?.data?.message || 'محصولات انتخاب‌شده با موفقیت حذف شدند')
        } catch (err) {
          message.error(err?.response?.data?.message || err?.message || 'خطا در حذف گروهی محصولات')
        }
      },
    })
  }

  const handleStatusToggle = async (record) => {
    if (!canUpdate) {
      message.error('شما مجوز ویرایش محصول را ندارید.')
      return
    }

    const nextActive = !record.isActive
    try {
      await api.put(`/products/${record._id}`, { isActive: nextActive })
      setProducts((prev) =>
        prev.map((p) =>
          p._id === record._id ? { ...p, isActive: nextActive } : p,
        ),
      )
      message.success('وضعیت محصول با موفقیت به‌روزرسانی شد')
    } catch (err) {
      message.error(err?.message || 'خطا در تغییر وضعیت محصول')
    }
  }

  const columns = [
    {
      title: 'تصویر',
      dataIndex: 'images',
      key: 'image',
      mobileThumb: true,
      render: (images) => {
        let url = null

        if (Array.isArray(images) && images.length > 0) {
          const first = images[0]
          url = typeof first === 'string' ? first : first?.url
        } else if (typeof images === 'string') {
          url = images
        } else if (images && typeof images === 'object' && images.url) {
          url = images.url
        }

        return url ? (
          <S3AdminImage src={url} width={50} height={50} />
        ) : null
      },
    },
    {
      title: 'نام محصول',
      dataIndex: 'name',
      key: 'name',
      mobileTitle: true,
    },
    // ستون نوع محصول (وقتی از صفحه اصلی محصولات استفاده می‌کنیم)
    ...(mode
      ? []
      : [
        {
          title: 'نوع محصول',
          dataIndex: 'productType',
          key: 'productType',
          render: (type) => (type === 'variable' ? 'متغیر' : 'ساده'),
        },
      ]),
    {
      title: 'SKU',
      dataIndex: 'sku',
      key: 'sku',
    },
    {
      title: 'ویژگی‌ها',
      key: 'features',
      render: (_, record) => {
        const now = new Date()
        const isSpecialActive = Boolean(record.isSpecialOffer && (!record.specialOfferEndTime || new Date(record.specialOfferEndTime) > now))
        const isFlashActive = Boolean(record.isFlashDeal && (!record.flashDealEndTime || new Date(record.flashDealEndTime) > now))
        return (
          <Space size={[0, 4]} wrap>
            {isSpecialActive && <Tag color="red">شگفت‌انگیز{record.discount ? ` (${record.discount}%)` : ''}</Tag>}
            {isFlashActive && <Tag color="gold">لحظه‌ای{record.discount ? ` (${record.discount}%)` : ''}</Tag>}
          </Space>
        )
      },
    },
    {
      title: 'دسته‌بندی',
      dataIndex: 'category',
      key: 'category',
      render: (category) =>
        categories.find((c) => c._id === category)?.name || '-',
    },
    {
      title: 'قیمت',
      dataIndex: 'price',
      key: 'price',
      render: (price, record) => {
        const now = new Date()
        const isSpecialActive = Boolean(
          record.isSpecialOffer &&
            (!record.specialOfferEndTime || new Date(record.specialOfferEndTime) > now),
        )
        const isFlashActive = Boolean(
          record.isFlashDeal &&
            (!record.flashDealEndTime || new Date(record.flashDealEndTime) > now),
        )
        const activeDiscount =
          (isSpecialActive || isFlashActive) && Number(record.discount) > 0
            ? Number(record.discount)
            : 0

        if (record.productType === 'variable') {
          if (Array.isArray(record.variants) && record.variants.length > 0) {
            const prices = record.variants.map((v) => Number(v.price) || 0).filter((p) => p > 0)
            if (prices.length > 0) {
              const minP = Math.min(...prices)
              const maxP = Math.max(...prices)
              const prefix = minP === maxP ? '' : 'از '
              if (activeDiscount > 0) {
                const { finalPrice } = calculateDiscountPricing(minP, activeDiscount)
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontWeight: 700, color: 'var(--ok)' }}>
                      {prefix}{formatCurrency(finalPrice)}
                    </span>
                    <span style={{ fontSize: 11.5, color: 'var(--ink-400)', textDecoration: 'line-through' }}>
                      {prefix}{formatCurrency(minP)}
                    </span>
                  </div>
                )
              }
              return `${prefix}${formatCurrency(minP)}`
            }
          }
          return <Tag color="blue">متغیر</Tag>
        }

        if (price == null) return '—'
        if (activeDiscount > 0) {
          const { finalPrice } = calculateDiscountPricing(price, activeDiscount)
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontWeight: 700, color: 'var(--ok)' }}>
                {formatCurrency(finalPrice)}
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--ink-400)', textDecoration: 'line-through' }}>
                {formatCurrency(price)}
              </span>
            </div>
          )
        }
        return formatCurrency(price)
      },
    },
    {
      title: 'موجودی',
      dataIndex: 'stock',
      key: 'stock',
      render: (stock) => (
        <Tag color={stock > 10 ? 'green' : stock > 0 ? 'orange' : 'red'}>
          {stock} عدد
        </Tag>
      ),
    },
    {
      title: 'وضعیت',
      mobileBadge: true,
      dataIndex: 'isActive',
      key: 'status',
      render: (status, record) => (
        <Switch
          checked={!!status}
          onChange={() => handleStatusToggle(record)}
          disabled={!canUpdate}
          checkedChildren="فعال"
          unCheckedChildren="غیرفعال"
        />
      ),
    },
    {
      title: 'عملیات',
      key: 'actions',
      render: (_, record) => (
        <Space>
          {canUpdate && (
            <Link to={`/products/edit/${record._id}`}>
            <Button type="primary" size="small" icon={<EditOutlined />}>
              ویرایش
            </Button>
          </Link>
          )}
          {canDelete && (
            <Button
            danger
            size="small"
            icon={<DeleteOutlined />}
            onClick={() => {
              Modal.confirm({
                title: 'حذف محصول',
                content:
                  'آیا از حذف این محصول مطمئن هستید؟ این عملیات قابل بازگشت نیست.',
                okText: 'حذف',
                cancelText: 'انصراف',
                okType: 'danger',
                onOk: async () => {
                  try {
                    await api.delete(`/products/${record._id}`)
                    message.success('محصول با موفقیت حذف شد')
                    fetchProducts()
                  } catch (err) {
                    message.error(err?.message || 'خطا در حذف محصول')
                  }
                },
              })
            }}
          >
            حذف
          </Button>
          )}
        </Space>
      ),
    },
  ]

  const rowSelection = canUpdate || canDelete ? {
    selectedRowKeys,
    onChange: setSelectedRowKeys,
    preserveSelectedRowKeys: true,
  } : undefined

  const handleSelectAll = async () => {
    if (!canUpdate) {
      message.error('شما مجوز انتخاب گروهی را ندارید.')
      return
    }

    try {
      const params = new URLSearchParams()
      if (filters.search) params.set('search', filters.search)
      if (filters.category) {
        params.set('category', filters.category)
        if (includeChildren) params.set('includeChildren', 'true')
      }
      if (filters.status) {
        if (filters.status === 'active') params.set('isActive[eq]', 'true')
        else if (filters.status === 'inactive') params.set('isActive[eq]', 'false')
      }
      if (mode === 'variable') params.set('productType', 'variable')
      else if (filters.productType) params.set('productType', filters.productType)

      const res = await api.get('/products/all-ids', { params })
      const ids = res?.data?.ids || []
      setSelectedRowKeys(ids)
      message.success(`${ids.length} محصول انتخاب شد`)
    } catch (err) {
      message.error('خطا در انتخاب همه محصولات')
    }
  }

  const onTableChange = (pag) => {
   setPagination((prev) => ({
     ...prev,
     current: pag.current,
     pageSize: pag.pageSize,
   }))
   fetchProducts(pag.current, pag.pageSize)
    const container =
      scrollContainerRef.current?.closest('.admin-content-area')
    if (container) {
      container.scrollTo({ top: 0, behavior: 'smooth' })
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
 }

  useEffect(() => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current)
    }
    searchDebounceRef.current = setTimeout(() => {
      fetchProducts(1, pagination.pageSize)
    }, 400)
    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.search, filters.searchField])

  // Handle Excel Export (existing)
  const handleExport = async () => {
    if (!canExport) {
      message.error('شما مجوز برون‌ریزی ندارید.')
      return
    }

    try {
      const response = await api.get('/products/export/excel', {
        responseType: 'blob',
        timeout: 0,
      })

      // Create a blob URL and trigger download
      const url = window.URL.createObjectURL(new Blob([response.data]))
      const link = document.createElement('a')
      link.href = url
      link.setAttribute('download', 'products.xlsx')
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)

      message.success('فایل Excel با موفقیت دانلود شد')
    } catch (err) {
      console.error('Error exporting products:', err)
      message.error('خطا در برون‌ریزی محصولات')
    }
  }

  // Handle CSV Export
  const handleExportCsv = async () => {
    if (!canExport) {
      message.error('شما مجوز برون‌ریزی ندارید.')
      return
    }

    try {
      const response = await api.get('/products/export/csv', {
        responseType: 'blob',
        timeout: 0,
      })

      const url = window.URL.createObjectURL(new Blob([response.data]))
      const link = document.createElement('a')
      link.href = url
      link.setAttribute('download', 'products.csv')
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)

      message.success('فایل CSV با موفقیت دانلود شد')
    } catch (err) {
      console.error('Error exporting products to CSV:', err)
      message.error('خطا در برون‌ریزی محصولات')
    }
  }

  const handleExportPricesOnlyCsv = async () => {
    if (!canExport) {
      message.error('شما مجوز برون‌ریزی ندارید.')
      return
    }

    try {
      const response = await api.get('/products/export/csv/prices', {
        responseType: 'blob',
        timeout: 0,
      })

      const url = window.URL.createObjectURL(new Blob([response.data]))
      const link = document.createElement('a')
      link.href = url
      link.setAttribute('download', 'products-prices.csv')
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)

      message.success('فایل CSV قیمت‌ها با موفقیت دانلود شد')
    } catch (err) {
      console.error('Error exporting product prices to CSV:', err)
      message.error('خطا در برون‌ریزی قیمت محصولات')
    }
  }

  const importLargeCsvInChunks = async (file, updateMode = false, currency = 'toman') => {
    const fileText = await file.text()
    const { headers, rows, parseErrors } = parseCsvText(fileText)

    if (parseErrors.length > 0) {
      const firstError = parseErrors[0]
      throw new Error(`CSV parse error at row ${firstError?.row ?? '-'}: ${firstError?.message || 'unknown error'}`)
    }

    if (!headers.length) {
      throw new Error('CSV header is missing or invalid')
    }

    if (!rows.length) {
      throw new Error('CSV file has no importable rows')
    }

    const chunks = buildCsvChunks(rows, headers)
    let totalImported = 0
    const aggregatedErrors = []

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      message.loading({
        key: CSV_IMPORT_MESSAGE_KEY,
        duration: 0,
        content: `Processing CSV chunk ${chunkIndex + 1} of ${chunks.length}`,
      })

      const chunkCsv = csvSerialize(headers, chunks[chunkIndex])

      let chunkUploaded = false
      let lastError = null

      for (let attempt = 1; attempt <= CSV_CHUNK_RETRY_COUNT; attempt++) {
        const importUrl = updateMode
          ? `/products/import/csv?mode=update&currency=${currency}`
          : `/products/import/csv?currency=${currency}`
        try {
          const chunkFormData = new FormData()
          chunkFormData.append(
            'file',
            new Blob([chunkCsv], { type: 'text/csv;charset=utf-8' }),
            `products-chunk-${chunkIndex + 1}.csv`,
          )

          const response = await api.post(importUrl, chunkFormData, {
            timeout: 600000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
          })

          const data = response?.data || {}
          totalImported += Number(data.imported || 0)

          if (Array.isArray(data.errors) && data.errors.length > 0) {
            aggregatedErrors.push(...data.errors.map((item) => `Chunk ${chunkIndex + 1}: ${item}`))
          }

          chunkUploaded = true
          lastError = null
          break
        } catch (error) {
          lastError = error
          if (attempt < CSV_CHUNK_RETRY_COUNT) {
            await wait(1000 * attempt)
          }
        }
      }

      if (!chunkUploaded && lastError) {
        throw lastError
      }
    }

    message.destroy(CSV_IMPORT_MESSAGE_KEY)

    return {
      imported: totalImported,
      errors: aggregatedErrors,
      totalChunks: chunks.length,
    }
  }
  // Upload props for CSV & Excel import
  const uploadProps = {
    name: 'file',
    multiple: false,
    accept: '.csv,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel',
    showUploadList: false,
    customRequest: async ({ file, onSuccess, onError }) => {
      setUploading(true)
      const isExcel = file.name.endsWith('.xlsx') || file.name.endsWith('.xls')
      const shouldUseChunkImport = !isExcel && file.size > CSV_DIRECT_UPLOAD_LIMIT_BYTES

      const updateMode = importUpdateMode
      const currency = importCurrency

      try {
        let data

        if (shouldUseChunkImport) {
          data = await importLargeCsvInChunks(file, updateMode, currency)
        } else {
          const formData = new FormData()
          formData.append('file', file)

          const importUrl = updateMode
            ? `/products/import?mode=update&currency=${currency}`
            : `/products/import?currency=${currency}`
          const response = await api.post(importUrl, formData, {
            timeout: 600000, // 10 minutes timeout for large files
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
          })
          data = response.data
        }

        onSuccess(data)
        if (Array.isArray(data?.errors) && data.errors.length > 0) {
          message.warning(`${data.imported || 0} products imported with ${data.errors.length} warnings`)
        } else {
          message.success(data?.message || `${data?.imported || 0} products imported successfully`)
        }

        setImportModalVisible(false)
        setImportUpdateMode(false)
        fetchProducts() // Refresh product list
      } catch (err) {
        message.destroy(CSV_IMPORT_MESSAGE_KEY)
        console.error('Error importing products:', err)
        const status = err?.response?.status
        const serverMessage = err?.response?.data?.message
        const isNetworkError = !err?.response

        let errorMessage = serverMessage || err.message || 'Error importing products'

        if (status === 413) {
          errorMessage = 'File is larger than the server upload limit'
        } else if (err?.code === 'ECONNABORTED') {
          errorMessage = 'Import request timed out before completion'
        } else if (isNetworkError) {
          errorMessage = 'Network connection dropped during CSV import'
        }

        onError(err)
        message.error(errorMessage)
      } finally {
        message.destroy(CSV_IMPORT_MESSAGE_KEY)
        setUploading(false)
      }
    },
  }

  const handleUpdateTimer = async () => {
    try {
      setLoading(true)
      const endTime = specialOfferEndTime instanceof Date
        ? specialOfferEndTime.toISOString()
        : new Date(specialOfferEndTime).toISOString()

      const res = await api.put('/products/special-offers/timer', { endTime })
      const count = res?.data?.data?.modifiedCount || 0
      const skipped = res?.data?.data?.skippedCount || 0
      const skipNote = skipped > 0 ? `؛ ${skipped} محصول چون عضو تخفیف زمان‌دار بودند نادیده گرفته شدند` : ''

      if (count > 0) {
        message.success(`زمان برای ${count} محصول با موفقیت به‌روزرسانی شد${skipNote}`)
        setTimerModalVisible(false)
        fetchProducts()
      } else {
        message.warning('هیچ محصولی با وضعیت «شگفت‌انگیز» پیدا نشد. لطفاً ابتدا تیک شگفت‌انگیز را برای محصولات مورد نظر فعال کنید.')
      }
    } catch (err) {
      message.error(err?.message || 'خطا در به‌روزرسانی زمان')
    } finally {
      setLoading(false)
    }
  }

  const handleDisableTimer = async () => {
    try {
      setLoading(true)
      const res = await api.put('/products/special-offers/timer', { disable: true })
      const count = res?.data?.data?.modifiedCount || 0
      const skipped = res?.data?.data?.skippedCount || 0
      const skipNote = skipped > 0 ? `؛ ${skipped} محصول چون عضو تخفیف زمان‌دار بودند نادیده گرفته شدند` : ''

      message.success(`تایمر برای ${count} محصول غیرفعال شد${skipNote}`)
      setTimerModalVisible(false)
      fetchProducts()
    } catch (err) {
      message.error(err?.message || 'خطا در غیرفعال‌سازی تایمر')
    } finally {
      setLoading(false)
    }
  }

  const handleUpdateFlashTimer = async () => {
    try {
      setLoading(true)
      const endTime = flashDealEndTime instanceof Date
        ? flashDealEndTime.toISOString()
        : new Date(flashDealEndTime).toISOString()

      const res = await api.put('/products/flash-deals/timer', { endTime })
      const count = res?.data?.data?.modifiedCount || 0
      const skipped = res?.data?.data?.skippedCount || 0
      const skipNote = skipped > 0 ? `؛ ${skipped} محصول چون عضو تخفیف زمان‌دار بودند نادیده گرفته شدند` : ''

      if (count > 0) {
        message.success(`تایمر پیشنهاد زمان‌دار (لحظه‌ای) برای ${formatNumber(count)} محصول به‌روزرسانی شد${skipNote}`)
        setFlashTimerModalVisible(false)
        fetchProducts()
      } else {
        message.warning('هیچ محصولی با وضعیت فعال «زمان‌دار (لحظه‌ای)» پیدا نشد.')
      }
    } catch (err) {
      message.error(err?.message || 'خطا در به‌روزرسانی تایمر پیشنهاد زمان‌دار')
    } finally {
      setLoading(false)
    }
  }

  const handleDisableFlashTimer = async () => {
    try {
      setLoading(true)
      const res = await api.put('/products/flash-deals/timer', { disable: true })
      const count = res?.data?.data?.modifiedCount || 0
      const skipped = res?.data?.data?.skippedCount || 0
      const skipNote = skipped > 0 ? `؛ ${skipped} محصول چون عضو تخفیف زمان‌دار بودند نادیده گرفته شدند` : ''

      message.success(`تایمر پیشنهاد زمان‌دار برای ${formatNumber(count)} محصول غیرفعال شد${skipNote}`)
      setFlashTimerModalVisible(false)
      fetchProducts()
    } catch (err) {
      message.error(err?.message || 'خطا در غیرفعال‌سازی تایمر پیشنهاد زمان‌دار')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div ref={scrollContainerRef}>
     <PageHeader
        title="لیست محصولات"
        actions={
          <>
<Space wrap size={8}>
                      {canImport && (
                        <Dropdown
                          menu={{
                            items: [
                              {
                                key: 'import-csv',
                                icon: <ImportOutlined />,
                                label: 'درون‌ریزی CSV',
                                onClick: () => { setImportUpdateMode(false); setImportModalVisible(true) },
                              },
                              {
                                key: 'update-csv',
                                icon: <ImportOutlined />,
                                label: 'به‌روزرسانی از CSV',
                                onClick: () => { setImportUpdateMode(true); setImportModalVisible(true) },
                              },
                            ],
                          }}
                        >
                          <Button icon={<ImportOutlined />}>
                            درون‌ریزی <DownOutlined />
                          </Button>
                        </Dropdown>
                      )}
                      {canExport && (
                        <Dropdown
                          menu={{
                            items: [
                              {
                                key: 'export-excel',
                                icon: <ExportOutlined />,
                                label: 'برون‌ریزی Excel',
                                onClick: handleExport,
                              },
                              {
                                key: 'export-csv',
                                icon: <ExportOutlined />,
                                label: 'برون‌ریزی CSV',
                                onClick: handleExportCsv,
                              },
                              {
                                key: 'export-csv-prices-only',
                                icon: <ExportOutlined />,
                                label: 'Export Prices Only (CSV)',
                                onClick: handleExportPricesOnlyCsv,
                              },
                            ],
                          }}
                        >
                          <Button icon={<ExportOutlined />}>
                            برون‌ریزی <DownOutlined />
                          </Button>
                        </Dropdown>
                      )}
                      {canUpdate && (
                        <Dropdown
                          menu={{
                            items: [
                              {
                                key: 'special-offer-timer',
                                icon: <FieldTimeOutlined />,
                                label: 'تنظیم تایمر شگفت‌انگیز',
                                onClick: () => setTimerModalVisible(true),
                              },
                              {
                                key: 'flash-deal-timer',
                                icon: <FieldTimeOutlined />,
                                label: 'تنظیم تایمر فرصت‌های زمان‌دار (لحظه‌ای)',
                                onClick: () => setFlashTimerModalVisible(true),
                              },
                            ],
                          }}
                        >
                          <Button icon={<MoreOutlined />}>
                            عملیات بیشتر <DownOutlined />
                          </Button>
                        </Dropdown>
                      )}
                      {canCreate && (
                        <Link to="/products/new">
                          <Button type="primary" icon={<PlusOutlined />}>
                            محصول جدید
                          </Button>
                        </Link>
                      )}
                    </Space>
          </>
        }
      />

      <div className="filter-bar">
        <Input.Group compact style={{ display: 'flex', width: 420, maxWidth: '100%' }}>
          <Select
            value={filters.searchField}
            onChange={(value) =>
              setFilters((prev) => ({ ...prev, searchField: value }))
            }
            style={{ width: 120, maxWidth: '100%' }}
          >
            <Select.Option value="all">همه</Select.Option>
            <Select.Option value="name">نام</Select.Option>
            <Select.Option value="sku">SKU</Select.Option>
          </Select>
          <Input
            placeholder={
              filters.searchField === 'sku' ? 'جستجو بر اساس SKU...' :
                filters.searchField === 'name' ? 'جستجو بر اساس نام محصول...' :
                  'جستجو بر اساس نام یا SKU...'
            }
            prefix={<SearchOutlined />}
            style={{ flex: 1 }}
            allowClear
            onChange={(e) =>
              setFilters((prev) => ({ ...prev, search: e.target.value }))
            }
          />
        </Input.Group>
        <Select
          placeholder="دسته‌بندی"
          style={{ width: 320, minWidth: 240, maxWidth: '100%' }}
          allowClear
          loading={categoriesLoading}
          showSearch
          optionLabelProp="label"
          optionFilterProp="label"
          dropdownMatchSelectWidth={false}
          value={filters.category || undefined}
          onChange={(value) => {
            setFilters((prev) => ({ ...prev, category: value || null }))
            resetDynamicFilters()
          }}
          onDropdownVisibleChange={(open) => {
            if (open) fetchCategoriesTree()
          }}
        >
          {categories.map((c) => {
            const fullName = String(c.name || '').trim()
            const leafName = String(c.title || '').trim() || fullName
            const separator = ' > '
            const lastSeparatorIndex = fullName.lastIndexOf(separator)
            const parentPath =
              lastSeparatorIndex >= 0 ? fullName.slice(0, lastSeparatorIndex) : ''

            const label = parentPath ? `${leafName} - ${parentPath}` : leafName

            return (
              <Select.Option key={c._id} value={c._id} label={label} title={fullName}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, lineHeight: 1.2 }}>
                  <div style={{ fontWeight: 600 }}>{leafName}</div>
                  {parentPath && <div style={{ fontSize: 11, color: '#888' }}>{parentPath}</div>}
                </div>
              </Select.Option>
            )
          })}
        </Select>
        {filters.category && (
          <Checkbox
            checked={includeChildren}
            onChange={(e) => setIncludeChildren(e.target.checked)}
          >
            نمایش محصولات زیردسته‌ها
          </Checkbox>
        )}
        <Select
          placeholder='وضعیت'
          style={{ width: 150, maxWidth: '100%' }}
          allowClear
          onChange={(value) =>
            setFilters((prev) => ({ ...prev, status: value || null }))
          }
        >
          <Select.Option value="active">فعال</Select.Option>
          <Select.Option value="inactive">غیرفعال</Select.Option>
        </Select>
        <Select
          placeholder="نوع محصول"
          style={{ width: 165, maxWidth: '100%' }}
          allowClear
          onChange={(value) =>
            setFilters((prev) => ({ ...prev, productType: value || '' }))
          }
        >
          <Select.Option value="simple">محصول ساده</Select.Option>
          <Select.Option value="variable">محصول متغیر</Select.Option>
        </Select>
        <Select
          placeholder="نوع تخفیف"
          style={{ width: 175, maxWidth: '100%' }}
          allowClear
          value={filters.promo || undefined}
          onChange={(value) =>
            setFilters((prev) => ({ ...prev, promo: value || null }))
          }
        >
          <Select.Option value="special">شگفت‌انگیز</Select.Option>
          <Select.Option value="flash">زمان‌دار (لحظه‌ای)</Select.Option>
        </Select>

        {/* Dynamic Filters based on Category */}
        {filterableProperties.map((prop, index) => {
          const propKey = prop._id || `${prop.name}-${index}`
          const placeholder = prop.unit ? `${prop.name} (${prop.unit})` : prop.name
          const uniqueOptions = []
          if (prop.type === 'select' && Array.isArray(prop.options)) {
            const seenOptions = new Set()
            for (const opt of prop.options) {
              if (opt === null || opt === undefined) continue
              const optStr = String(opt)
              if (!optStr.trim() || seenOptions.has(optStr)) continue
              seenOptions.add(optStr)
              uniqueOptions.push(optStr)
            }
          }

          if (prop.type === 'select' && uniqueOptions.length > 0) {
            return (
              <Select
                key={propKey}
                placeholder={placeholder}
                style={{ width: 150, maxWidth: '100%' }}
                allowClear
                showSearch
                optionFilterProp="label"
                onChange={(value) => handleDynamicSelectChange(prop.name, value)}
                value={dynamicFilters[prop.name] ?? undefined}
                options={uniqueOptions.map((opt) => ({ value: opt, label: opt }))}
              />
            )
          }

          return (
            <Input
              key={propKey}
              placeholder={placeholder}
              style={{ width: 150, maxWidth: '100%' }}
              allowClear
              onChange={(e) => handleDynamicInputChange(prop.name, e.target.value)}
              onPressEnter={(e) => commitDynamicInput(prop.name, e.currentTarget.value)}
              value={dynamicInputValues[prop.name] ?? ''}
            />
          )
        })}
      </div>

      {rowSelection && (
      <div
        style={{
          marginBottom: 16,
          padding: 12,
          background: selectedRowKeys.length > 0 ? '#e6f7ff' : '#fafafa',
          borderRadius: 8,
          border: selectedRowKeys.length > 0 ? '1px solid #91d5ff' : '1px solid #f0f0f0',
        }}
      >
        <Space wrap>
          {canUpdate && (
          <Button size="small" onClick={handleSelectAll}>
            انتخاب همه محصولات ({pagination.total})
          </Button>
          )}
          {selectedRowKeys.length > 0 && (
            <>
              <span style={{ fontWeight: 'bold', color: '#b45309' }}>
                {selectedRowKeys.length} محصول انتخاب شده
              </span>
              <Button size="small" onClick={() => setSelectedRowKeys([])}>
                لغو انتخاب
              </Button>
              {canUpdate && (
                <>
                  <Button
                    size="small"
                    type="primary"
                    style={{ background: '#0f6b33', borderColor: '#0f6b33' }}
                    icon={<CheckCircleOutlined />}
                    onClick={() => {
                      Modal.confirm({
                        title: 'فعال‌سازی گروهی',
                        content: `آیا می‌خواهید ${selectedRowKeys.length} محصول را فعال کنید؟`,
                        okText: 'بله، فعال کن',
                        cancelText: 'انصراف',
                        onOk: async () => {
                          try {
                            const res = await api.post('/products/bulk-status', {
                              ids: selectedRowKeys,
                              isActive: true,
                            })
                            message.success(res?.data?.message || 'محصولات فعال شدند')
                            setSelectedRowKeys([])
                            fetchProducts()
                          } catch (err) {
                            message.error('خطا در فعال‌سازی محصولات')
                          }
                        },
                      })
                    }}
                  >
                    فعال‌سازی ({selectedRowKeys.length})
                  </Button>
                  <Button
                    size="small"
                    style={{ background: '#8a6200', borderColor: '#8a6200', color: '#fff' }}
                    icon={<StopOutlined />}
                    onClick={() => {
                      Modal.confirm({
                        title: 'غیرفعال‌سازی گروهی',
                        content: `آیا می‌خواهید ${selectedRowKeys.length} محصول را غیرفعال کنید؟`,
                        okText: 'بله، غیرفعال کن',
                        cancelText: 'انصراف',
                        okType: 'danger',
                        onOk: async () => {
                          try {
                            const res = await api.post('/products/bulk-status', {
                              ids: selectedRowKeys,
                              isActive: false,
                            })
                            message.success(res?.data?.message || 'محصولات غیرفعال شدند')
                            setSelectedRowKeys([])
                            fetchProducts()
                          } catch (err) {
                            message.error('خطا در غیرفعال‌سازی محصولات')
                          }
                        },
                      })
                    }}
                  >
                    غیرفعال‌سازی ({selectedRowKeys.length})
                  </Button>
                </>
              )}
              {canDelete && (
              <Button size="small" danger onClick={handleBulkDelete}>
                حذف گروهی ({selectedRowKeys.length})
              </Button>
              )}
            </>
          )}
        </Space>
      </div>
      )}

      <ResponsiveTable
        columns={columns}
        dataSource={products}
        loading={loading}
        rowKey="_id"
        scroll={{ x: 'max-content' }}
        rowSelection={rowSelection}
        pagination={{
          current: pagination.current,
          pageSize: pagination.pageSize,
          total: pagination.total,
          showSizeChanger: true,
          pageSizeOptions: ['20', '50', '100', '200', '500'],
          showTotal: (total) => `${total} محصول`,
        }}
        onChange={onTableChange}
      />

      {/* Import Modal */}
      <Modal
        title={importUpdateMode ? 'به‌روزرسانی محصولات از فایل (CSV / Excel)' : 'درون‌ریزی محصولات از فایل (CSV / Excel)'}
        open={importModalVisible}
        onCancel={() => { setImportModalVisible(false); setImportUpdateMode(false) }}
        footer={null}
        width={650}
      >
        {/* Currency Selection Box */}
        <div style={{ marginBottom: 16, padding: 12, background: importCurrency === 'rial' ? '#fffbe6' : '#f6ffed', border: `1px solid ${importCurrency === 'rial' ? '#ffe58f' : '#b7eb8f'}`, borderRadius: 8 }}>
          <div style={{ fontWeight: 'bold', marginBottom: 8, color: importCurrency === 'rial' ? '#874d00' : '#135200' }}>
            واحد قیمت در فایل ورودی:
          </div>
          <Radio.Group
            value={importCurrency}
            onChange={(e) => setImportCurrency(e.target.value)}
            buttonStyle="solid"
          >
            <Radio.Button value="toman">تومان (پیش‌فرض فروشگاه)</Radio.Button>
            <Radio.Button value="rial">ریال (تبدیل خودکار به تومان با حذف صفر)</Radio.Button>
          </Radio.Group>
          <div style={{ marginTop: 8, fontSize: '0.85em', color: importCurrency === 'rial' ? '#d46b08' : '#0f6b33' }}>
            {importCurrency === 'rial'
              ? '⚠️ توجه: قیمت‌ها از فایل بر حسب ریال خوانده شده و با تقسیم بر ۱۰، به تومان در سیستم ثبت می‌شوند (مناسب فایل‌های خروجی سپیدار، هلو و فاکتورهای رسمی پخش‌کنندگان).'
              : 'قیمت‌های فایل مستقیماً به عنوان تومان در سیستم ذخیره می‌شوند.'}
          </div>
        </div>

        <div style={{ marginBottom: 16 }}>
          {importUpdateMode ? (
            <>
              <p>
                فایل <strong>CSV</strong> یا <strong>Excel (.xlsx)</strong> خود را آپلود کنید. محصولات موجود بر اساس <strong>SKU</strong> یا <strong>کد محصول (productCode)</strong> شناسایی و به‌روزرسانی می‌شوند.
              </p>
              <p style={{ fontSize: '0.9em', color: '#666', marginTop: 8 }}>
                ✅ تصاویر و سایر اطلاعات حفظ می‌شوند — فقط فیلدهای موجود در فایل به‌روز می‌شوند.
              </p>
              <p style={{ fontSize: '0.9em', color: '#666' }}>
                ✅ اگر محصولی با SKU/کد محصول یافت نشود، به عنوان محصول جدید ایجاد می‌شود.
              </p>
              <p style={{ fontSize: '0.9em', color: '#b45309' }}>
                💡 از هر دو هدر فارسی (نام محصول، قیمت، موجودی، ...) یا انگلیسی (name, price, stock, ...) می‌توانید استفاده کنید.
              </p>
              <code style={{ display: 'block', padding: 8, background: '#f5f5f5', marginBottom: 8 }}>
                name,sku,productCode,productType,price,compareAtPrice,stock,category,brand,description,isActive,isFeatured,imageUrls
              </code>
            </>
          ) : (
            <>
              <p>
                فایل <strong>CSV</strong> یا <strong>Excel (.xlsx)</strong> خود را با فرمت ستون‌های زیر آماده کنید:
              </p>
              <p style={{ fontSize: '0.9em', color: '#b45309' }}>
                💡 هم هدرهای فارسی (نام محصول، قیمت، موجودی، دسته‌بندی، برند، ...) و هم هدرهای انگلیسی پشتیبانی می‌شوند.
              </p>
              <code style={{ display: 'block', padding: 8, background: '#f5f5f5', marginBottom: 8 }}>
                name,sku,productType,price,compareAtPrice,stock,category,brand,description,isActive,isFeatured,imageUrls
              </code>
              <p style={{ fontSize: '0.9em', color: '#666' }}>
                نکته: نام دسته‌بندی و برند با انعطاف‌پذیری کاراکترهای فارسی با سیستم مطابقت داده می‌شوند.
              </p>
            </>
          )}
        </div>

        <Dragger {...uploadProps} disabled={uploading}>
          <p className="ant-upload-drag-icon">
            <InboxOutlined />
          </p>
          <p className="ant-upload-text">
            فایل CSV یا Excel (.xlsx) را اینجا بکشید یا کلیک کنید
          </p>
          <p className="ant-upload-hint">
            پشتیبانی کامل از فایل‌های .csv و .xlsx اکسل با جداکننده‌های کاما و نقطه ویرگول (;)
          </p>
        </Dragger>
      </Modal>

      {/* Special Offer Timer Modal */}
      <Modal
        title="تنظیم تایمر پیشنهاد شگفت‌انگیز"
        open={timerModalVisible}
        onCancel={() => setTimerModalVisible(false)}
        onOk={handleUpdateTimer}
        okText="ذخیره زمان"
        cancelText="انصراف"
        confirmLoading={loading}
        footer={[
          <Button key="disable" danger onClick={handleDisableTimer} loading={loading}>
            غیرفعال کردن تایمر
          </Button>,
          <Button key="back" onClick={() => setTimerModalVisible(false)}>
            انصراف
          </Button>,
          <Button key="submit" type="primary" onClick={handleUpdateTimer} loading={loading}>
            ذخیره زمان
          </Button>,
        ]}
      >
        <p style={{ marginBottom: 12, color: '#666' }}>
          این زمان برای <strong>همه</strong> محصولاتی که تیک «شگفت‌انگیز» (Special Offer) دارند اعمال خواهد شد.
        </p>
        <div style={{ marginBottom: 16 }}>
          <label style={{ display: 'block', marginBottom: 8, fontWeight: 600 }}>زمان پایان (تاریخ و ساعت شمسی):</label>
          <JalaliDateTimePicker
            value={specialOfferEndTime}
            onChange={setSpecialOfferEndTime}
            showTime
            presets="future"
            minDate={new Date()}
          />
        </div>
      </Modal>

      {/* Flash Deal Timer Modal */}
      <Modal
        title="تنظیم تایمر فرصت‌های زمان‌دار (پیشنهاد لحظه‌ای)"
        open={flashTimerModalVisible}
        onCancel={() => setFlashTimerModalVisible(false)}
        onOk={handleUpdateFlashTimer}
        okText="ذخیره زمان"
        cancelText="انصراف"
        confirmLoading={loading}
        footer={[
          <Button key="disable" danger onClick={handleDisableFlashTimer} loading={loading}>
            غیرفعال کردن تایمر
          </Button>,
          <Button key="back" onClick={() => setFlashTimerModalVisible(false)}>
            انصراف
          </Button>,
          <Button key="submit" type="primary" onClick={handleUpdateFlashTimer} loading={loading}>
            ذخیره زمان
          </Button>,
        ]}
      >
        <p style={{ marginBottom: 12, color: 'var(--ink-500)' }}>
          این زمان پایان برای <strong>همه</strong> محصولاتی که وضعیت «زمان‌دار / پیشنهاد لحظه‌ای» دارند اعمال خواهد شد.
        </p>
        <div style={{ marginBottom: 16 }}>
          <label style={{ display: 'block', marginBottom: 8, fontWeight: 600 }}>زمان پایان (تاریخ و ساعت شمسی):</label>
          <JalaliDateTimePicker
            value={flashDealEndTime}
            onChange={setFlashDealEndTime}
            showTime
            presets="future"
            minDate={new Date()}
          />
        </div>
      </Modal>
    </div>
  )
}

export default ProductsList
