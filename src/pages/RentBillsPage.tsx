import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react'

import {
  CalendarDays,
  CheckCircle2,
  CircleDollarSign,
  Download,
  FileText,
  LoaderCircle,
  Plus,
  ReceiptText,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'

import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'

import { SearchInput } from '../components/ui/SearchInput'
import { recordAuditEvent } from '../services/firebase/audit'
import {
  createRoomRentRate,
  deleteRoomRentRate,
  ensureRentBillAssignmentMonthLocks,
  ensureRentRateUsageLocks,
  generateRentBillsForMonth,
  getRentBillErrorMessage,
  listRentBills,
  listRoomRentRates,
  previewRentBillsForMonth,
  type RentBillGenerationResult,
  type RentBillRecord,
  type RoomRentRateRecord,
} from '../services/firebase/rentBills'
import { listProperties, type PropertyRecord } from '../services/firebase/properties'
import { listRooms, type RoomRecord } from '../services/firebase/rooms'
import { listTenantAssignments, type TenantAssignmentRecord } from '../services/firebase/tenantAssignments'
import { listTenants, type TenantRecord } from '../services/firebase/tenants'
import { roomRentRateFormSchema } from '../schemas/rentBill'
import './rent-bills.css'

type RentBillsPageProps = {
  ownerUid: string
}

type RateFormState = {
  roomId: string
  effectiveFrom: string
  monthlyRent: string
  notes: string
}

function getToday(): string {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')

  return `${year}-${month}-${day}`
}

function getCurrentBillingMonth(): string {
  return getToday().slice(0, 7)
}

function getPreviousBillingMonth(): string {
  const today = new Date()
  const previousMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1)
  return `${previousMonth.getFullYear()}-${String(previousMonth.getMonth() + 1).padStart(2, '0')}`
}

function emptyRateForm(roomId = ''): RateFormState {
  return {
    roomId,
    effectiveFrom: getToday(),
    monthlyRent: '',
    notes: '',
  }
}

function parseTakaToPoisha(value: string): number | null {
  const normalized = value.trim()

  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
    return null
  }

  const [wholePart, fractionalPart = ''] = normalized.split('.')
  const whole = Number(wholePart)
  const fractional = Number((fractionalPart + '00').slice(0, 2))
  const amount = whole * 100 + fractional

  return Number.isSafeInteger(amount) ? amount : null
}

function formatTaka(amountMinor: number): string {
  return `৳${new Intl.NumberFormat('en-BD', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100)}`
}

// jsPDF's built-in Helvetica font does not reliably contain the Bangladeshi
// Taka sign. Use its ASCII currency code in the PDF so every viewer renders it.
function formatTakaForPdf(amountMinor: number): string {
  return `BDT ${new Intl.NumberFormat('en-BD', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100)}`
}

function formatDate(value: string): string {
  const date = new Date(`${value}T00:00:00`)

  if (Number.isNaN(date.getTime())) return value

  return new Intl.DateTimeFormat('en-BD', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date)
}

function formatCreatedAt(value: RentBillRecord['createdAt']): string {
  if (!value) return 'Unavailable'

  return new Intl.DateTimeFormat('en-BD', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(value.toDate())
}

function formatBillingMonth(value: string): string {
  const date = new Date(`${value}-01T00:00:00`)

  if (Number.isNaN(date.getTime())) return value

  return new Intl.DateTimeFormat('en-BD', {
    month: 'long',
    year: 'numeric',
  }).format(date)
}

const RENT_RATE_PDF_BENGALI_PATTERN = /[\u0980-\u09FF]/
const RENT_RATE_PDF_BENGALI_FONT = 'Noto Serif Bengali'

type RentRatePdfCell = {
  raw?: unknown
  text?: string[]
  x: number
  y: number
  width: number
  height: number
  styles: {
    fontSize?: number
    fontStyle?: string
    textColor?: unknown
    halign?: string
  }
  padding: (side: 'left' | 'right' | 'top' | 'bottom') => number
}

async function ensureRentRatePdfBengaliFont(): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) {
    throw new Error('Bengali PDF text rendering is unavailable in this browser.')
  }

  const sample = 'বাংলা পরীক্ষা যুক্তাক্ষর'
  const [regularFaces, boldFaces] = await Promise.all([
    document.fonts.load(`400 12px "${RENT_RATE_PDF_BENGALI_FONT}"`, sample),
    document.fonts.load(`700 12px "${RENT_RATE_PDF_BENGALI_FONT}"`, sample),
  ])
  await document.fonts.ready

  if (regularFaces.length === 0 || boldFaces.length === 0) {
    throw new Error('The Bengali font could not be loaded. Check your internet connection and try the PDF download again.')
  }
}

function drawRentRatePdfBengaliCell(pdf: jsPDF, cell: RentRatePdfCell): void {
  const text = typeof cell.raw === 'string' || typeof cell.raw === 'number'
    ? String(cell.raw)
    : (cell.text ?? []).join('\n')
  if (!RENT_RATE_PDF_BENGALI_PATTERN.test(text)) return

  const paddingLeft = cell.padding('left')
  const paddingRight = cell.padding('right')
  const paddingTop = cell.padding('top')
  const paddingBottom = cell.padding('bottom')
  const availableWidthPt = Math.max(1, cell.width - paddingLeft - paddingRight)
  const availableHeightPt = Math.max(1, cell.height - paddingTop - paddingBottom)
  const pixelsPerPoint = 96 / 72 * 2.5
  let fontSizePx = Math.max(5, (cell.styles.fontSize ?? 8) * pixelsPerPoint)
  const color = Array.isArray(cell.styles.textColor)
    ? cell.styles.textColor.map((part) => Number(part) || 0)
    : [38, 54, 74]

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const measureCanvas = document.createElement('canvas')
    const measure = measureCanvas.getContext('2d')
    if (!measure) throw new Error('Could not prepare Bengali text for the PDF.')

    const bold = String(cell.styles.fontStyle ?? '').includes('bold')
    measure.font = `${bold ? '700' : '400'} ${fontSizePx}px "${RENT_RATE_PDF_BENGALI_FONT}", "Nirmala UI", serif`
    const paddingX = fontSizePx * 0.14
    const paddingY = fontSizePx * 0.12
    const maxWidthPx = availableWidthPt * pixelsPerPoint
    const maxTextWidth = Math.max(1, maxWidthPx - paddingX * 2)
    const lines: string[] = []

    for (const paragraph of text.replace(/\r/g, '').split('\n')) {
      const words = paragraph.trim().split(/\s+/).filter(Boolean)
      if (words.length === 0) {
        lines.push('')
        continue
      }
      let line = ''
      for (const word of words) {
        const candidate = line ? `${line} ${word}` : word
        if (line && measure.measureText(candidate).width > maxTextWidth) {
          lines.push(line)
          line = word
        } else {
          line = candidate
        }
      }
      if (line) lines.push(line)
    }

    const metric = measure.measureText(lines.find(Boolean) || text)
    const ascent = metric.actualBoundingBoxAscent || fontSizePx * 0.86
    const descent = metric.actualBoundingBoxDescent || fontSizePx * 0.28
    const lineHeight = fontSizePx * 1.3
    const contentWidth = Math.max(1, ...lines.map((line) => measure.measureText(line).width))
    const widthPx = contentWidth + paddingX * 2
    const heightPx = paddingY * 2 + ascent + descent + Math.max(0, lines.length - 1) * lineHeight

    if (widthPx > maxWidthPx || heightPx > availableHeightPt * pixelsPerPoint) {
      fontSizePx *= 0.88
      continue
    }

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.ceil(widthPx))
    canvas.height = Math.max(1, Math.ceil(heightPx))
    const draw = canvas.getContext('2d')
    if (!draw) throw new Error('Could not render Bengali text for the PDF.')
    draw.font = `${bold ? '700' : '400'} ${fontSizePx}px "${RENT_RATE_PDF_BENGALI_FONT}", "Nirmala UI", serif`
    draw.textBaseline = 'alphabetic'
    draw.fillStyle = `rgb(${color[0]}, ${color[1]}, ${color[2]})`
    lines.forEach((line, index) => {
      if (line) draw.fillText(line, paddingX, paddingY + ascent + index * lineHeight)
    })

    const imageWidthPt = canvas.width / pixelsPerPoint
    const imageHeightPt = canvas.height / pixelsPerPoint
    const align = cell.styles.halign ?? 'left'
    const imageX = align === 'right'
      ? cell.x + cell.width - paddingRight - imageWidthPt
      : align === 'center'
        ? cell.x + (cell.width - imageWidthPt) / 2
        : cell.x + paddingLeft
    const imageY = cell.y + paddingTop + Math.max(0, (availableHeightPt - imageHeightPt) / 2)
    pdf.addImage(canvas.toDataURL('image/png'), 'PNG', imageX, imageY, imageWidthPt, imageHeightPt)
    return
  }

  throw new Error('A Bengali tenant name is too long to fit in the PDF.')
}

export function RentBillsPage({ ownerUid }: RentBillsPageProps) {
  const [rates, setRates] = useState<RoomRentRateRecord[]>([])
  const [bills, setBills] = useState<RentBillRecord[]>([])
  const [rooms, setRooms] = useState<RoomRecord[]>([])
  const [properties, setProperties] = useState<PropertyRecord[]>([])
  const [tenantAssignments, setTenantAssignments] = useState<TenantAssignmentRecord[]>([])
  const [tenants, setTenants] = useState<TenantRecord[]>([])

  const [isLoading, setIsLoading] = useState(true)
  const [pageError, setPageError] = useState('')
  const [pageSuccess, setPageSuccess] = useState('')

  const [isRateDialogOpen, setIsRateDialogOpen] = useState(false)
  const [rateForm, setRateForm] = useState<RateFormState>(emptyRateForm())
  const [rateFormError, setRateFormError] = useState('')
  const [isSavingRate, setIsSavingRate] = useState(false)
  const [deletingRateId, setDeletingRateId] = useState('')

  const [billingMonth, setBillingMonth] = useState(getPreviousBillingMonth)
  const [isGenerationConfirmOpen, setIsGenerationConfirmOpen] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)
  const [generationResult, setGenerationResult] =
    useState<RentBillGenerationResult | null>(null)

  const [billSearch, setBillSearch] = useState('')
  const [billMonthFilter, setBillMonthFilter] = useState(getPreviousBillingMonth)
  const [activeReviewSection, setActiveReviewSection] = useState<'rates' | 'bills'>('rates')
  const [isDownloadingRatesPdf, setIsDownloadingRatesPdf] = useState(false)

  const loadData = useCallback(async () => {
    setIsLoading(true)
    setPageError('')

    try {
      const [nextRates, nextBills, nextRooms, nextProperties, nextTenantAssignments, nextTenants] =
        await Promise.all([
          listRoomRentRates(ownerUid),
          listRentBills(ownerUid),
          listRooms(ownerUid),
          listProperties(ownerUid),
          listTenantAssignments(ownerUid),
          listTenants(ownerUid),
        ])

      // Protect rate records referenced by older issued bills before the
      // user can attempt to delete an unused rate.
      await ensureRentRateUsageLocks(ownerUid, nextBills)
      await ensureRentBillAssignmentMonthLocks(ownerUid, nextBills)

      setRates(nextRates)
      setBills(nextBills)
      setRooms(nextRooms)
      setProperties(nextProperties)
      setTenantAssignments(nextTenantAssignments)
      setTenants(nextTenants)
    } catch (error: unknown) {
      setPageError(getRentBillErrorMessage(error))
    } finally {
      setIsLoading(false)
    }
  }, [ownerUid])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const propertyById = useMemo(
    () => new Map(properties.map((property) => [property.id, property])),
    [properties],
  )

  const roomById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room])),
    [rooms],
  )

  const activeTenantIds = useMemo(
    () => new Set(tenants.filter((tenant) => tenant.status === 'active').map((tenant) => tenant.id)),
    [tenants],
  )

  // Inactive rooms are outside Rent & Bills: they are hidden from the page,
  // excluded from bill previews/totals, and cannot receive new rent bills.
  const nonInactiveRoomIds = useMemo(
    () => new Set(rooms.filter((room) => room.status !== 'inactive').map((room) => room.id)),
    [rooms],
  )

  const visibleBills = useMemo(
    () => bills.filter((bill) => roomById.get(bill.roomId)?.status !== 'inactive'),
    [bills, roomById],
  )

  const rateIdsUsedByIssuedBills = useMemo(
    () => new Set(
      bills.flatMap((bill) => bill.rateBreakdown.map((snapshot) => snapshot.rateId)),
    ),
    [bills],
  )

  const generationPreview = useMemo(
    () => billingMonth
      ? previewRentBillsForMonth(
        billingMonth,
        tenantAssignments.filter((assignment) => nonInactiveRoomIds.has(assignment.roomId)),
        rates,
        visibleBills,
      )
      : { billingMonth: '', items: [] },
    [billingMonth, tenantAssignments, nonInactiveRoomIds, rates, visibleBills],
  )

  const pendingRentPreviews = useMemo(
    () => generationPreview.items.filter((item) =>
      !item.alreadyExists && !item.errorMessage,
    ),
    [generationPreview],
  )

  const legacyIssuedRentBills = useMemo(
    () => visibleBills
      .filter((bill) => bill.billingMonth === billingMonth)
      .map((bill) => {
        const latestRateSnapshot = [...bill.rateBreakdown].sort(
          (a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom),
        ).at(-1)
        return {
          bill,
          fullMonthlyReferenceMinor: latestRateSnapshot?.monthlyRentMinor ?? bill.totalMinor,
        }
      })
      .filter(({ bill, fullMonthlyReferenceMinor }) =>
        bill.totalMinor !== fullMonthlyReferenceMinor,
      ),
    [visibleBills, billingMonth],
  )

  const ratePreview = useMemo(() => {
    if (!rateForm.roomId || !rateForm.effectiveFrom) return null

    const proposedRentMinor = parseTakaToPoisha(rateForm.monthlyRent)
    if (proposedRentMinor === null || proposedRentMinor <= 0) return null

    const roomRates = rates.filter((rate) => rate.roomId === rateForm.roomId)
    const duplicateRate = roomRates.find(
      (rate) => rate.effectiveFrom === rateForm.effectiveFrom,
    ) ?? null
    const previousRate = roomRates
      .filter((rate) => rate.effectiveFrom < rateForm.effectiveFrom)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0] ?? null

    return {
      proposedRentMinor,
      duplicateRate,
      previousRate,
      differenceMinor: previousRate
        ? proposedRentMinor - previousRate.monthlyRentMinor
        : 0,
    }
  }, [rates, rateForm.roomId, rateForm.effectiveFrom, rateForm.monthlyRent])

  const rentRateOverview = useMemo(() => {
    // Keep every immutable rate record for billing and ledger history, but show
    // only the latest effective rate once per room in this overview.
    const latestRateByRoom = new Map<string, RoomRentRateRecord>()
    for (const rate of rates) {
      const existing = latestRateByRoom.get(rate.roomId)
      if (!existing || rate.effectiveFrom > existing.effectiveFrom) {
        latestRateByRoom.set(rate.roomId, rate)
      }
    }

    const englishCollator = new Intl.Collator('en', {
      sensitivity: 'base',
      numeric: true,
    })
    const banglaCollator = new Intl.Collator('bn', {
      sensitivity: 'base',
      numeric: true,
    })

    return [...latestRateByRoom.values()]
      .filter((rate) => roomById.get(rate.roomId)?.status !== 'inactive')
      .map((rate) => {
        const room = roomById.get(rate.roomId)
        const property = propertyById.get(rate.propertyId)
        const currentTenantNames: string[] = Array.from(new Set<string>(
          tenantAssignments
            .filter((assignment) =>
              assignment.roomId === rate.roomId &&
              assignment.status === 'current' &&
              assignment.moveOutDate === null,
            )
            .map((assignment) => assignment.tenantName.trim())
            .filter((name): name is string => Boolean(name)),
        )).sort((a, b) => a.localeCompare(b, 'bn', { sensitivity: 'base' }))

        return {
          rate,
          room,
          property,
          tenantLabel: currentTenantNames.length > 0
            ? currentTenantNames.join(', ')
            : 'Vacant',
          sortName: currentTenantNames[0] ?? '',
        }
      })
      .sort((a, b) => {
        if (!a.sortName && b.sortName) return 1
        if (a.sortName && !b.sortName) return -1
        if (!a.sortName && !b.sortName) {
          return (a.room?.roomNumber ?? a.rate.roomCode).localeCompare(
            b.room?.roomNumber ?? b.rate.roomCode,
            'en',
            { numeric: true, sensitivity: 'base' },
          )
        }

        const aIsBangla = /[\u0980-\u09FF]/.test(a.sortName)
        const bIsBangla = /[\u0980-\u09FF]/.test(b.sortName)
        if (aIsBangla !== bIsBangla) return aIsBangla ? 1 : -1
        return (aIsBangla ? banglaCollator : englishCollator).compare(
          a.sortName,
          b.sortName,
        )
      })
  }, [rates, roomById, propertyById, tenantAssignments])

  const activePropertyIds = useMemo(
    () => new Set(
      properties
        .filter((property) => property.status === 'active')
        .map((property) => property.id),
    ),
    [properties],
  )

  const selectableRooms = useMemo(
    () => rooms.filter((room) => activePropertyIds.has(room.propertyId) && room.status !== 'inactive'),
    [rooms, activePropertyIds],
  )

  const activeTenantRoomIds = useMemo(
    () => new Set(
      tenantAssignments
        .filter((assignment) =>
          assignment.status === 'current' &&
          assignment.moveOutDate === null &&
          activeTenantIds.has(assignment.tenantId),
        )
        .map((assignment) => assignment.roomId),
    ),
    [tenantAssignments, activeTenantIds],
  )

  const selectableTenantRooms = useMemo(
    () => selectableRooms.filter((room) => activeTenantRoomIds.has(room.id)),
    [selectableRooms, activeTenantRoomIds],
  )

  const rentRateCoverage = useMemo(() => {
    const roomIdsWithRates = new Set(rates.map((rate) => rate.roomId))
    const currentTenantNamesByRoom = new Map<string, string[]>()

    for (const assignment of tenantAssignments) {
      if (
        assignment.status !== 'current' ||
        assignment.moveOutDate !== null
      ) {
        continue
      }

      const tenantName = assignment.tenantName.trim()
      if (!tenantName) continue

      const names = currentTenantNamesByRoom.get(assignment.roomId) ?? []
      if (!names.includes(tenantName)) names.push(tenantName)
      currentTenantNamesByRoom.set(assignment.roomId, names)
    }

    const missingRooms = selectableRooms
      .filter((room) => !roomIdsWithRates.has(room.id))
      .map((room) => ({
        room,
        property: propertyById.get(room.propertyId),
        tenantNames: (currentTenantNamesByRoom.get(room.id) ?? []).sort((a, b) => {
          const aIsBangla = /[\u0980-\u09FF]/.test(a)
          const bIsBangla = /[\u0980-\u09FF]/.test(b)
          if (aIsBangla !== bIsBangla) return aIsBangla ? 1 : -1
          return a.localeCompare(b, aIsBangla ? 'bn' : 'en', {
            sensitivity: 'base',
            numeric: true,
          })
        }),
      }))
      .sort((a, b) => {
        const propertyOrder = (a.property?.name ?? a.room.propertyCode).localeCompare(
          b.property?.name ?? b.room.propertyCode,
          'en',
          { sensitivity: 'base', numeric: true },
        )
        if (propertyOrder !== 0) return propertyOrder

        const floorOrder = a.room.floorName.localeCompare(
          b.room.floorName,
          'en',
          { sensitivity: 'base', numeric: true },
        )
        if (floorOrder !== 0) return floorOrder

        return a.room.roomNumber.localeCompare(b.room.roomNumber, 'en', {
          sensitivity: 'base',
          numeric: true,
        })
      })

    const coveredRooms = selectableRooms.length - missingRooms.length

    return {
      totalRooms: selectableRooms.length,
      coveredRooms,
      missingRooms,
      coveragePercent: selectableRooms.length > 0
        ? Math.round((coveredRooms / selectableRooms.length) * 100)
        : 0,
    }
  }, [rates, selectableRooms, tenantAssignments, propertyById])

  const billMonths = useMemo(
    () =>
      [...new Set([getPreviousBillingMonth(), getCurrentBillingMonth(), ...visibleBills.map((bill) => bill.billingMonth)])]
        .sort()
        .reverse(),
    [visibleBills],
  )

  const filteredBills = useMemo(() => {
    const searchTerm = billSearch.trim().toLowerCase()

    return visibleBills.filter((bill) => {
      if (billMonthFilter !== 'all' && bill.billingMonth !== billMonthFilter) {
        return false
      }

      if (!searchTerm) return true

      return [
        bill.tenantName,
        bill.tenantCode,
        bill.roomCode,
        bill.roomNumber,
        bill.floorName,
        bill.propertyCode,
        bill.billingMonth,
      ]
        .join(' ')
        .toLowerCase()
        .includes(searchTerm)
    })
  }, [visibleBills, billMonthFilter, billSearch])

  const selectedMonthBills = useMemo(
    () => visibleBills.filter((bill) => bill.billingMonth === billingMonth),
    [visibleBills, billingMonth],
  )

  const selectedMonthBilledTotalMinor = useMemo(
    () => selectedMonthBills.reduce((sum, bill) => sum + bill.totalMinor, 0),
    [selectedMonthBills],
  )

  async function handleDownloadRentRatePdf() {
    if (isDownloadingRatesPdf || isLoading || rentRateOverview.length === 0) return

    setIsDownloadingRatesPdf(true)
    setPageError('')
    setPageSuccess('')

    try {
      const hasBengaliTenant = rentRateOverview.some(({ tenantLabel }) =>
        RENT_RATE_PDF_BENGALI_PATTERN.test(tenantLabel),
      )
      if (hasBengaliTenant) await ensureRentRatePdfBengaliFont()

      const pdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' })
      const pageWidth = pdf.internal.pageSize.getWidth()
      const pageHeight = pdf.internal.pageSize.getHeight()
      const margin = 36
      const navy: [number, number, number] = [16, 44, 80]
      const gold: [number, number, number] = [213, 165, 46]
      const ink: [number, number, number] = [38, 54, 74]
      const muted: [number, number, number] = [100, 116, 139]
      const border: [number, number, number] = [232, 225, 213]
      const white: [number, number, number] = [255, 255, 255]

      pdf.setFillColor(...navy)
      pdf.rect(0, 0, pageWidth, 66, 'F')
      pdf.setFillColor(...gold)
      pdf.rect(0, 64, pageWidth, 2, 'F')
      pdf.setFont('helvetica', 'bold')
      pdf.setFontSize(15)
      pdf.setTextColor(...white)
      pdf.text("T&N House's", margin, 27)
      pdf.setFont('helvetica', 'normal')
      pdf.setFontSize(9)
      pdf.setTextColor(225, 232, 240)
      pdf.text('RENT RATE REPORT', margin, 47)
      pdf.text(`Generated: ${formatDate(getToday())}`, pageWidth - margin, 27, { align: 'right' })

      pdf.setFont('helvetica', 'normal')
      pdf.setFontSize(8)
      pdf.setTextColor(...muted)
      pdf.text(`${rentRateOverview.length} room rent rate record(s) · amounts in BDT`, margin, 88)

      // Group the PDF by the existing property names in this order.
      // PropertyOS currently stores a property's name/address/notes, rather
      // than a separate property-type field, so match the requested labels
      // against the saved property name and retain any other names afterward.
      const propertyReportOrder = [
        '5-Storey Apartment',
        'Half-Building',
        'TIN-Shed',
        'Market',
      ] as const
      const normalizePropertyLabel = (value: string) =>
        value
          .normalize('NFKC')
          .toLocaleLowerCase()
          .replace(/[^a-z0-9]/g, '')
      const getPropertyReportGroup = (propertyName: string) => {
        const normalizedName = normalizePropertyLabel(propertyName)
        return (propertyReportOrder.find((label) => {
          const normalizedLabel = normalizePropertyLabel(label)
          return normalizedName.includes(normalizedLabel)
        }) ?? propertyName.trim()) || 'Unassigned Property'
      }

      const propertyGroups = new Map<string, typeof rentRateOverview>()
      for (const item of rentRateOverview) {
        const propertyName = item.property?.name ?? item.rate.propertyCode
        const groupName = getPropertyReportGroup(propertyName || 'Unassigned Property')
        const group = propertyGroups.get(groupName) ?? []
        group.push(item)
        propertyGroups.set(groupName, group)
      }

      const propertyNameCollator = new Intl.Collator('en', {
        numeric: true,
        sensitivity: 'base',
      })
      const roomNumberCollator = new Intl.Collator('en', {
        numeric: true,
        sensitivity: 'base',
      })
      const sortedPropertyGroups = [...propertyGroups.entries()].sort(([a], [b]) => {
        const aIndex = propertyReportOrder.indexOf(a as (typeof propertyReportOrder)[number])
        const bIndex = propertyReportOrder.indexOf(b as (typeof propertyReportOrder)[number])
        const aRank = aIndex === -1 ? Number.MAX_SAFE_INTEGER : aIndex
        const bRank = bIndex === -1 ? Number.MAX_SAFE_INTEGER : bIndex
        if (aRank !== bRank) return aRank - bRank
        return propertyNameCollator.compare(a, b)
      })

      const body = sortedPropertyGroups.flatMap(([propertyName, items]) => {
        const groupHeading = {
          content: propertyName,
          colSpan: 4,
          styles: {
            fillColor: navy,
            textColor: white,
            fontStyle: 'bold' as const,
            fontSize: 9,
            cellPadding: 7,
          },
        }
        const rateRows = [...items]
          .sort((a, b) => roomNumberCollator.compare(
            a.room?.roomNumber ?? a.rate.roomCode,
            b.room?.roomNumber ?? b.rate.roomCode,
          ))
          .map(({ rate, room, tenantLabel }) => [
            tenantLabel,
            room?.roomNumber ?? rate.roomCode,
            formatTakaForPdf(rate.monthlyRentMinor),
            formatDate(rate.effectiveFrom),
          ])

        return [[groupHeading], ...rateRows]
      })

      autoTable(pdf, {
        head: [['Tenant', 'Room', 'Rent Rate', 'Date']],
        body,
        startY: 101,
        margin: { top: 78, bottom: 42, left: margin, right: margin },
        showHead: 'everyPage',
        styles: {
          font: 'helvetica',
          fontSize: 8.5,
          cellPadding: 8,
          overflow: 'linebreak',
          valign: 'middle',
          textColor: ink,
          lineColor: border,
          lineWidth: 0.35,
        },
        headStyles: {
          fillColor: navy,
          textColor: white,
          fontStyle: 'bold',
          fontSize: 8.5,
        },
        alternateRowStyles: { fillColor: [250, 249, 246] },
        columnStyles: {
          0: { cellWidth: 215 },
          1: { cellWidth: 85 },
          2: { cellWidth: 110, halign: 'right' },
          3: { cellWidth: 105, halign: 'center' },
        },
        didParseCell: (hookData) => {
          if (hookData.section === 'body' && hookData.column.index === 0) {
            const tenantName = String(hookData.cell.raw ?? '')
            if (RENT_RATE_PDF_BENGALI_PATTERN.test(tenantName)) hookData.cell.text = []
          }
        },
        didDrawCell: (hookData) => {
          if (hookData.section === 'body' && hookData.column.index === 0) {
            drawRentRatePdfBengaliCell(pdf, hookData.cell as unknown as RentRatePdfCell)
          }
        },
        didDrawPage: (hookData) => {
          if (hookData.pageNumber > 1) {
            pdf.setFillColor(...navy)
            pdf.rect(0, 0, pageWidth, 45, 'F')
            pdf.setFont('helvetica', 'bold')
            pdf.setFontSize(11)
            pdf.setTextColor(...white)
            pdf.text("T&N House's", margin, 22)
            pdf.setFont('helvetica', 'normal')
            pdf.setFontSize(8)
            pdf.setTextColor(225, 232, 240)
            pdf.text('Rent rate report', margin, 36)
          }
        },
      })

      const pageCount = pdf.getNumberOfPages()
      for (let page = 1; page <= pageCount; page += 1) {
        pdf.setPage(page)
        pdf.setDrawColor(...border)
        pdf.setLineWidth(0.5)
        pdf.line(margin, pageHeight - 27, pageWidth - margin, pageHeight - 27)
        pdf.setFont('helvetica', 'normal')
        pdf.setFontSize(7)
        pdf.setTextColor(...muted)
        pdf.text('Rent rate shown is the latest saved rate for each room.', margin, pageHeight - 13)
        pdf.text(`Page ${page} of ${pageCount}`, pageWidth - margin, pageHeight - 13, { align: 'right' })
      }

      pdf.save(`rent-rate-report-${getToday()}.pdf`)
      setPageSuccess('Rent rate PDF downloaded successfully.')
    } catch (error: unknown) {
      setPageError(error instanceof Error ? error.message : 'Could not generate the rent rate PDF.')
    } finally {
      setIsDownloadingRatesPdf(false)
    }
  }

  function openRateDialog(roomId = '') {
    setRateForm(emptyRateForm(roomId))
    setRateFormError('')
    setPageError('')
    setPageSuccess('')
    setIsRateDialogOpen(true)
  }

  function closeRateDialog() {
    if (isSavingRate) return

    setIsRateDialogOpen(false)
    setRateForm(emptyRateForm())
    setRateFormError('')
  }

  function updateRateField<K extends keyof RateFormState>(
    field: K,
    value: RateFormState[K],
  ) {
    setRateForm((current) => ({ ...current, [field]: value }))
  }

  async function handleRateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (isSavingRate) return

    setRateFormError('')
    setPageError('')
    setPageSuccess('')

    const monthlyRentMinor = parseTakaToPoisha(rateForm.monthlyRent)

    if (monthlyRentMinor === null || monthlyRentMinor <= 0) {
      setRateFormError('Enter a valid monthly rent greater than ৳0.00, using up to two decimal places.')
      return
    }

    const parsed = roomRentRateFormSchema.safeParse({
      roomId: rateForm.roomId,
      effectiveFrom: rateForm.effectiveFrom,
      monthlyRentMinor,
      notes: rateForm.notes,
    })

    if (!parsed.success) {
      setRateFormError(
        parsed.error.issues[0]?.message ?? 'Review the rent rate details.',
      )
      return
    }

    setIsSavingRate(true)

    try {
      const rateId = await createRoomRentRate(ownerUid, parsed.data)
      const selectedRoom = rooms.find((room) => room.id === parsed.data.roomId)
      const roomLabel = selectedRoom ? `${selectedRoom.roomCode} · Room ${selectedRoom.roomNumber}` : 'Selected room'
      await recordAuditEvent(ownerUid, {
        action: 'rate_added',
        entityType: 'rent_rate',
        entityId: rateId,
        entityLabel: `${roomLabel} rent rate`,
        summary: `Set monthly rent for ${roomLabel} to ${formatTaka(parsed.data.monthlyRentMinor)}, effective ${parsed.data.effectiveFrom}.`,
      })
      setIsRateDialogOpen(false)
      setRateForm(emptyRateForm())
      setPageSuccess('Rent rate saved. Previously issued bills and their rate snapshots were not changed.')
      await loadData()
    } catch (error: unknown) {
      setRateFormError(getRentBillErrorMessage(error))
    } finally {
      setIsSavingRate(false)
    }
  }

  async function handleDeleteRate(rate: RoomRentRateRecord) {
    if (deletingRateId || isSavingRate || isGenerating) return

    if (rateIdsUsedByIssuedBills.has(rate.id)) {
      setPageError(
        'This rent rate is already used by an issued bill. It cannot be deleted; add a new rate with a different effective date instead.',
      )
      return
    }

    const room = roomById.get(rate.roomId)
    const roomLabel = room
      ? `Room ${room.roomNumber} (${room.roomCode})`
      : `Room ${rate.roomCode}`
    const confirmed = window.confirm(
      `Delete the unused rent rate for ${roomLabel}, effective ${rate.effectiveFrom}? You can add it again with the same effective date. Issued bills will not be changed.`,
    )
    if (!confirmed) return

    setDeletingRateId(rate.id)
    setPageError('')
    setPageSuccess('')

    try {
      await deleteRoomRentRate(ownerUid, rate.id)
      await recordAuditEvent(ownerUid, {
        action: 'rate_deleted',
        entityType: 'rent_rate',
        entityId: rate.id,
        entityLabel: `${roomLabel} rent rate`,
        summary: `Deleted unused rent rate ${formatTaka(rate.monthlyRentMinor)}, effective ${rate.effectiveFrom}.`,
      })
      setPageSuccess(
        `Unused rent rate for ${roomLabel} was deleted. You can now enter the corrected rate using the same effective date.`,
      )
      await loadData()
    } catch (error: unknown) {
      setPageError(getRentBillErrorMessage(error))
    } finally {
      setDeletingRateId('')
    }
  }

  async function handleGenerateBills() {
    if (isGenerating || !billingMonth) return

    setIsGenerating(true)
    setIsGenerationConfirmOpen(false)
    setPageError('')
    setPageSuccess('')
    setGenerationResult(null)

    try {
      const result = await generateRentBillsForMonth(ownerUid, billingMonth)
      if (result.created > 0) {
        await recordAuditEvent(ownerUid, {
          action: 'bills_generated',
          entityType: 'rent_bills',
          entityId: result.billingMonth,
          entityLabel: formatBillingMonth(result.billingMonth),
          summary: `Generated ${result.created} rent ${result.created === 1 ? 'bill' : 'bills'} for ${formatBillingMonth(result.billingMonth)}. ${result.alreadyExisted} already existed and ${result.skipped} were skipped.`,
        })
      }
      setGenerationResult(result)
      setPageSuccess(`Billing run completed for ${formatBillingMonth(result.billingMonth)}. Review the results below.`)
      await loadData()
    } catch (error: unknown) {
      setPageError(getRentBillErrorMessage(error))
    } finally {
      setIsGenerating(false)
    }
  }

  return (
    <>
      <header className="page-heading rent-page-heading">
        <div>
          <p className="eyebrow">Finance</p>
          <h1>Rent &amp; Bills</h1>
          <p className="page-description">
            Set dated room rent rates, generate monthly bills, and review the saved billing history.
          </p>
        </div>

        <button
          className="button button-primary"
          type="button"
          onClick={() => openRateDialog()}
          disabled={isLoading || selectableTenantRooms.length === 0}
        >
          <Plus size={17} aria-hidden="true" />
          Set rent rate
        </button>
      </header>

      {pageError && (
        <div className="properties-error" role="alert">
          <p>{pageError}</p>
          <button
            className="button button-secondary"
            type="button"
            onClick={() => void loadData()}
            disabled={isLoading}
          >
            <RefreshCw size={15} aria-hidden="true" />
            Retry
          </button>
        </div>
      )}

      {pageSuccess && (
        <div className="rent-success-message" role="status">
          <CheckCircle2 size={17} aria-hidden="true" />
          <span>{pageSuccess}</span>
          <button
            type="button"
            className="rent-dismiss-message"
            onClick={() => setPageSuccess('')}
            aria-label="Dismiss success message"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="rent-page-stack">
        <section className="rent-stats-grid" aria-label="Rent billing summary">
          <article className="rent-stat-card">
            <span className="rent-stat-icon rent-stat-icon--blue">
              <ReceiptText size={19} aria-hidden="true" />
            </span>
            <p>Issued bills</p>
            <strong>{isLoading ? '—' : selectedMonthBills.length}</strong>
            <small>{formatBillingMonth(billingMonth)}</small>
          </article>
          <article className="rent-stat-card">
            <span className="rent-stat-icon rent-stat-icon--green">
              <CalendarDays size={19} aria-hidden="true" />
            </span>
            <p>Billing month</p>
            <strong>{isLoading ? '—' : formatBillingMonth(billingMonth)}</strong>
            <small>Selected monthly period</small>
          </article>
          <article className="rent-stat-card">
            <span className="rent-stat-icon rent-stat-icon--purple">
              <CircleDollarSign size={19} aria-hidden="true" />
            </span>
            <p>Total billed</p>
            <strong>{isLoading ? '—' : formatTaka(selectedMonthBilledTotalMinor)}</strong>
            <small>Issued in {formatBillingMonth(billingMonth)}</small>
          </article>
        </section>

        <div className="rent-review-switcher" role="group" aria-label="Rent information sections">
          <button
            type="button"
            className={activeReviewSection === 'rates' ? 'rent-review-tab is-active' : 'rent-review-tab'}
            onClick={() => setActiveReviewSection('rates')}
            aria-pressed={activeReviewSection === 'rates'}
          >
            <CircleDollarSign size={17} aria-hidden="true" />
            <span>Rent Rate History</span>
            <small>{rentRateOverview.length}</small>
          </button>
          <button
            type="button"
            className={activeReviewSection === 'bills' ? 'rent-review-tab is-active' : 'rent-review-tab'}
            onClick={() => setActiveReviewSection('bills')}
            aria-pressed={activeReviewSection === 'bills'}
          >
            <ReceiptText size={17} aria-hidden="true" />
            <span>Issued Rent Bills</span>
            <small>{filteredBills.length}</small>
          </button>
        </div>

        <div className="rent-workspace-grid">
          <section className="panel rent-generator-panel">
            <div className="panel-heading">
              <div>
                <h2>Generate monthly bills</h2>
                <p>One full monthly rent bill for each tenant assignment that overlaps the selected month. The page defaults to the previous month.</p>
              </div>
              <span className="rent-panel-icon">
                <CalendarDays size={19} aria-hidden="true" />
              </span>
            </div>

            <label className="property-form-field rent-month-field">
              <span>Billing month <span aria-hidden="true">*</span></span>
              <input
                type="month"
                value={billingMonth}
                onChange={(event) => {
                  setBillingMonth(event.target.value)
                  setPageSuccess('')
                  setGenerationResult(null)
                }}
                required
              />
            </label>

            <p className="rent-help-text">
              Monthly billing rule: if a tenant occupies the room for even one day in the selected month, the full monthly rent is due. The month may have 28, 29, 30, or 31 days; the number of days does not change the rent. Existing issued bills are kept as-is.
            </p>
            <p className="rent-help-text">
              Arrears cycle: bills generated in January are for December, and bills generated in February are for January. The billing month defaults to the previous calendar month; the bill's creation date is saved separately when it is issued.
            </p>

            {!isLoading && pendingRentPreviews.length > 0 && (
              <section className="rent-monthly-charge-preview" role="status" aria-live="polite">
                <div className="rent-monthly-charge-preview-heading">
                  <strong>Full monthly rent preview</strong>
                  <span>{pendingRentPreviews.length} bill{pendingRentPreviews.length === 1 ? '' : 's'}</span>
                </div>
                <p>
                  Every listed tenant overlaps {formatBillingMonth(billingMonth)} and will be charged the full monthly rate, even when the occupancy period is only one day.
                </p>
                <div className="rent-monthly-charge-preview-list">
                  {pendingRentPreviews.slice(0, 8).map((item) => (
                    <div className="rent-monthly-charge-preview-row" key={item.assignmentId}>
                      <div>
                        <strong>{item.tenantName}</strong>
                        <span>{item.tenantCode} · Room {item.roomNumber} · {formatDate(item.occupancyStartDate)} – {formatDate(item.occupancyEndDate)}</span>
                        <small>{item.chargedDays} day{item.chargedDays === 1 ? '' : 's'} occupied · full monthly rate</small>
                      </div>
                      <strong>{formatTaka(item.totalMinor)}</strong>
                    </div>
                  ))}
                </div>
                {pendingRentPreviews.length > 8 && (
                  <small className="rent-monthly-charge-preview-more">And {pendingRentPreviews.length - 8} more monthly bill(s).</small>
                )}
              </section>
            )}

            {!isLoading && legacyIssuedRentBills.length > 0 && (
              <section className="rent-legacy-bill-alert" role="status" aria-live="polite">
                <strong>Previously issued bills need review</strong>
                <p>
                  These saved bills differ from the full monthly rate because they were issued under the previous calculation. PropertyOS keeps issued financial records unchanged, and running bill generation again will not replace them.
                </p>
                <div className="rent-legacy-bill-list">
                  {legacyIssuedRentBills.slice(0, 8).map(({ bill, fullMonthlyReferenceMinor }) => (
                    <div key={bill.id}>
                      <span><b>{bill.tenantName}</b> · Room {bill.roomNumber}</span>
                      <small>Saved: {formatTaka(bill.totalMinor)} · Full monthly rate reference: {formatTaka(fullMonthlyReferenceMinor)}</small>
                    </div>
                  ))}
                </div>
                {legacyIssuedRentBills.length > 8 && (
                  <small className="rent-legacy-bill-more">And {legacyIssuedRentBills.length - 8} more previously issued bill(s).</small>
                )}
              </section>
            )}

            {generationPreview.items.some((item) => !item.alreadyExists && item.errorMessage) && (
              <p className="rent-preview-error-note" role="status">
                Some assignments need attention because a valid rent calculation could not be prepared. Their errors will be shown in the generation report.
              </p>
            )}

            <button
              className="button button-primary rent-full-button"
              type="button"
              onClick={() => setIsGenerationConfirmOpen(true)}
              disabled={isLoading || isGenerating || !billingMonth}
            >
              {isGenerating ? (
                <LoaderCircle className="rent-spin" size={17} aria-hidden="true" />
              ) : (
                <ReceiptText size={17} aria-hidden="true" />
              )}
              {isGenerating ? 'Generating bills…' : 'Generate bills'}
            </button>

            {generationResult && (
              <div className="rent-generation-result" role="status">
                <h3>Generation report · {formatBillingMonth(generationResult.billingMonth)}</h3>
                {generationResult.created + generationResult.alreadyExisted + generationResult.skipped + generationResult.errors.length === 0 ? (
                  <p>No tenant assignments overlap this billing month.</p>
                ) : (
                  <div className="rent-result-counts">
                    <span><strong>{generationResult.created}</strong> created</span>
                    <span><strong>{generationResult.alreadyExisted}</strong> already existed</span>
                    <span><strong>{generationResult.skipped}</strong> skipped</span>
                    <span className={generationResult.errors.length > 0 ? 'has-errors' : ''}>
                      <strong>{generationResult.errors.length}</strong> errors
                    </span>
                  </div>
                )}
                {generationResult.errors.length > 0 && (
                  <details className="rent-generation-errors">
                    <summary>Review {generationResult.errors.length} item(s) that need attention</summary>
                    <ul>
                      {generationResult.errors.map((item) => (
                        <li key={`${item.assignmentId}-${item.message}`}>
                          <strong>{item.tenantName}</strong> · {item.tenantCode} · Room {item.roomNumber} ({item.roomCode})
                          <span>{item.message}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </section>

          {activeReviewSection === 'rates' && (
          <section className="panel rent-rates-panel">
            <div className="panel-heading">
              <div>
                <h2>Rent rate history</h2>
                <p>One latest rate per room is shown here. Every rent change remains recorded in that room's ledger.</p>
              </div>
              <div className="rent-rates-heading-actions">
                <button
                  className="button button-secondary rent-rate-pdf-button"
                  type="button"
                  onClick={() => void handleDownloadRentRatePdf()}
                  disabled={isLoading || isDownloadingRatesPdf || rentRateOverview.length === 0}
                >
                  {isDownloadingRatesPdf ? (
                    <LoaderCircle className="rent-spin" size={16} aria-hidden="true" />
                  ) : (
                    <Download size={16} aria-hidden="true" />
                  )}
                  {isDownloadingRatesPdf ? 'Preparing PDF…' : 'Download PDF'}
                </button>
                <span className="rent-panel-icon">
                  <CircleDollarSign size={19} aria-hidden="true" />
                </span>
              </div>
            </div>

            {!isLoading && (
              <div className="rent-rate-coverage" role="status" aria-live="polite">
                <div className="rent-rate-coverage-top">
                  <div>
                    <strong>{rentRateCoverage.coveredRooms} of {rentRateCoverage.totalRooms} rooms have rent rates</strong>
                    <span>
                      {rentRateCoverage.missingRooms.length === 0
                        ? 'Every selectable room has at least one rent rate.'
                        : `${rentRateCoverage.missingRooms.length} ${rentRateCoverage.missingRooms.length === 1 ? 'room needs' : 'rooms need'} a rent rate.`}
                    </span>
                  </div>
                  <strong className={rentRateCoverage.missingRooms.length > 0 ? 'rent-rate-coverage-count is-missing' : 'rent-rate-coverage-count'}>
                    {rentRateCoverage.coveragePercent}%
                  </strong>
                </div>
                <div
                  className="rent-rate-coverage-track"
                  role="progressbar"
                  aria-label="Rooms with rent rates"
                  aria-valuemin={0}
                  aria-valuemax={rentRateCoverage.totalRooms}
                  aria-valuenow={rentRateCoverage.coveredRooms}
                >
                  <span style={{ width: `${rentRateCoverage.coveragePercent}%` }} />
                </div>
              </div>
            )}

            {!isLoading && rentRateCoverage.missingRooms.length > 0 && (
              <details
                className="rent-missing-rate-panel"
                open={rentRateCoverage.missingRooms.length <= 10}
              >
                <summary>
                  <span>
                    <strong>Rooms without rent rates</strong>
                    <small>Identify rooms that still need a monthly rent amount.</small>
                  </span>
                  <b>{rentRateCoverage.missingRooms.length} missing</b>
                </summary>
                <div className="rent-missing-rate-list">
                  {rentRateCoverage.missingRooms.map(({ room, property, tenantNames }) => (
                    <article className="rent-missing-rate-item" key={room.id}>
                      <div className="rent-missing-rate-copy">
                        <strong>
                          {tenantNames.length > 0 ? tenantNames.join(', ') : 'Vacant'}
                          {' · '}Room {room.roomNumber}
                        </strong>
                        <span>
                          {property?.name ?? room.propertyCode}
                          {' · '}Floor {room.floorName}
                          {' · '}{room.roomCode}
                        </span>
                      </div>
                      <button
                        className="button button-secondary rent-missing-rate-action"
                        type="button"
                        onClick={() => openRateDialog(room.id)}
                        disabled={isSavingRate}
                      >
                        <Plus size={14} aria-hidden="true" />
                        Set rate
                      </button>
                    </article>
                  ))}
                </div>
              </details>
            )}

            {isLoading ? (
              <div className="properties-state rent-inline-state" role="status">
                <LoaderCircle className="rent-spin" size={22} aria-hidden="true" />
                <p>Loading rent rates…</p>
              </div>
            ) : rentRateOverview.length === 0 ? (
              <div className="rent-empty-inline">
                <FileText size={23} aria-hidden="true" />
                <strong>No rent rates for available rooms</strong>
                <p>Add a room rate for an available room before generating rent bills. Inactive rooms are excluded.</p>
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => openRateDialog()}
                  disabled={selectableTenantRooms.length === 0}
                >
                  <Plus size={16} aria-hidden="true" />
                  Add first rate
                </button>
              </div>
            ) : (
              <>
                <div className="rent-rate-table-wrap" aria-label="Rent rate history table">
                  <table className="rent-rate-table">
                    <thead>
                      <tr>
                        <th scope="col">Tenant</th>
                        <th scope="col">Room</th>
                        <th scope="col" className="is-numeric">Rent Rate</th>
                        <th scope="col">Date</th>
                        <th scope="col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rentRateOverview.map(({ rate, room, property, tenantLabel }) => {
                        const isRateLocked = rateIdsUsedByIssuedBills.has(rate.id)
                        return (
                          <tr key={rate.roomId}>
                            <td>
                              <strong className="rent-rate-table-primary">{tenantLabel}</strong>
                              <span className="rent-rate-table-secondary">
                                {property?.name ?? rate.propertyCode}
                                {room ? ` · Floor ${room.floorName}` : ''}
                              </span>
                              {rate.notes && (
                                <span className="rent-rate-table-note">{rate.notes}</span>
                              )}
                            </td>
                            <td>
                              <strong>{room?.roomNumber ?? rate.roomCode}</strong>
                              <span className="rent-rate-table-secondary">{rate.roomCode}</span>
                            </td>
                            <td className="is-numeric">
                              <strong className="rent-rate-table-amount">{formatTaka(rate.monthlyRentMinor)}</strong>
                              <span className="rent-rate-table-secondary">per month</span>
                            </td>
                            <td>{formatDate(rate.effectiveFrom)}</td>
                            <td>
                              <div className="rent-rate-table-actions">
                                <span className={isRateLocked ? 'rent-rate-table-lock is-locked' : 'rent-rate-table-lock'}>
                                  {isRateLocked ? 'Used in issued bill' : 'Unused rate'}
                                </span>
                                <button
                                  type="button"
                                  className="button button-secondary rent-rate-delete-button"
                                  onClick={() => void handleDeleteRate(rate)}
                                  disabled={
                                    isRateLocked ||
                                    Boolean(deletingRateId) ||
                                    isSavingRate ||
                                    isGenerating ||
                                    isLoading
                                  }
                                  title={
                                    isRateLocked
                                      ? 'This rate is used by an issued bill and cannot be deleted.'
                                      : 'Delete this unused rent rate'
                                  }
                                >
                                  {deletingRateId === rate.id ? (
                                    <LoaderCircle className="rent-spin" size={14} aria-hidden="true" />
                                  ) : (
                                    <Trash2 size={14} aria-hidden="true" />
                                  )}
                                  {deletingRateId === rate.id ? 'Deleting…' : 'Delete'}
                                </button>
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="rent-rate-list">
                {rentRateOverview.map(({ rate, room, property, tenantLabel }) => (
                  <article className="rent-rate-item" key={rate.roomId}>
                    <div className="rent-rate-main">
                      <div className="rent-rate-heading">
                        <strong>{tenantLabel} - Room {room?.roomNumber ?? rate.roomCode}</strong>
                        <span>{formatTaka(rate.monthlyRentMinor)} <small>/ month</small></span>
                      </div>
                      <p>
                        {property?.name ?? rate.propertyCode}
                        {room ? ` · Floor ${room.floorName}` : ''}
                      </p>
                      <div className="rent-rate-meta">
                        <span>Effective {formatDate(rate.effectiveFrom)}</span>
                        {rate.notes && <span className="rent-rate-note">{rate.notes}</span>}
                      </div>
                      <div className="rent-rate-actions">
                        {rateIdsUsedByIssuedBills.has(rate.id) ? (
                          <span className="rent-rate-locked-note">
                            Used in an issued bill · protected
                          </span>
                        ) : (
                          <span className="rent-rate-available-note">
                            Not used in an issued bill · can be deleted
                          </span>
                        )}
                        <button
                          type="button"
                          className="button button-secondary rent-rate-delete-button"
                          onClick={() => void handleDeleteRate(rate)}
                          disabled={
                            rateIdsUsedByIssuedBills.has(rate.id) ||
                            Boolean(deletingRateId) ||
                            isSavingRate ||
                            isGenerating ||
                            isLoading
                          }
                          title={
                            rateIdsUsedByIssuedBills.has(rate.id)
                              ? 'This rate is used by an issued bill and cannot be deleted.'
                              : 'Delete this unused rent rate'
                          }
                        >
                          {deletingRateId === rate.id ? (
                            <LoaderCircle className="rent-spin" size={14} aria-hidden="true" />
                          ) : (
                            <Trash2 size={14} aria-hidden="true" />
                          )}
                          {deletingRateId === rate.id ? 'Deleting…' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
                </div>
              </>
            )}
          </section>
          )}

          {activeReviewSection === 'bills' && (
        <section className="panel rent-bills-panel">
          <div className="panel-heading rent-bills-heading">
            <div>
              <h2>Issued rent bills</h2>
              <p>Saved bill values and rate breakdowns remain historical snapshots.</p>
            </div>
            <span className="rent-bill-count">{filteredBills.length} shown</span>
          </div>

          <div className="rent-bills-toolbar">
            <SearchInput
              value={billSearch}
              onChange={setBillSearch}
              placeholder="Search tenant, room, or month…"
            />
            <label className="rent-filter-field">
              <span>Month</span>
              <select
                value={billMonthFilter}
                onChange={(event) => setBillMonthFilter(event.target.value)}
                aria-label="Filter bills by billing month"
              >
                <option value="all">All months</option>
                {billMonths.map((month) => (
                  <option value={month} key={month}>{formatBillingMonth(month)}</option>
                ))}
              </select>
            </label>
          </div>

          {isLoading ? (
            <div className="properties-state" role="status">
              <LoaderCircle className="rent-spin" size={22} aria-hidden="true" />
              <p>Loading issued bills…</p>
            </div>
          ) : filteredBills.length === 0 ? (
            <div className="rent-empty-inline rent-empty-bills">
              <ReceiptText size={25} aria-hidden="true" />
              <strong>{visibleBills.length === 0 ? 'No rent bills for available rooms yet' : 'No matching bills'}</strong>
              <p>
                {visibleBills.length === 0
                  ? 'Choose a billing month above and generate bills after adding rent rates for the occupied rooms. Inactive rooms are excluded.'
                  : 'Try another search term or billing month.'}
              </p>
            </div>
          ) : (
            <div className="rent-bill-list">
              {filteredBills.map((bill) => (
                <article className="rent-bill-card" key={bill.id}>
                  <div className="rent-bill-card-top">
                    <div className="rent-bill-person">
                      <strong>{bill.tenantName}</strong>
                      <span>{bill.tenantCode}</span>
                    </div>
                    <div className="rent-bill-amount">
                      <strong>{formatTaka(bill.totalMinor)}</strong>
                      <span className="rent-issued-status">Issued</span>
                    </div>
                  </div>

                  <div className="rent-bill-details">
                    <span><small>Billing month</small><strong>{formatBillingMonth(bill.billingMonth)}</strong></span>
                    <span><small>Created on</small><strong>{formatCreatedAt(bill.createdAt)}</strong></span>
                    <span><small>Room</small><strong>{bill.roomCode} · {bill.roomNumber}</strong></span>
                    <span><small>Property</small><strong>{bill.propertyCode}</strong></span>
                    <span><small>Occupancy</small><strong>{formatDate(bill.occupancyStartDate)} – {formatDate(bill.occupancyEndDate)}</strong></span>
                    <span><small>Days occupied (reference)</small><strong>{bill.chargedDays}</strong></span>
                  </div>

                  <details className="rent-bill-breakdown">
                    <summary>View saved rate breakdown ({bill.rateBreakdown.length})</summary>
                    <div className="rent-breakdown-list">
                      {bill.rateBreakdown.map((part, index) => (
                        <div className="rent-breakdown-row" key={`${part.rateId}-${part.segmentStartDate}-${index}`}>
                          <div>
                            <strong>{formatTaka(part.monthlyRentMinor)} per month</strong>
                            <span>Rate effective {formatDate(part.effectiveFrom)}</span>
                            <span>Occupancy: {formatDate(part.segmentStartDate)} – {formatDate(part.segmentEndDate)} · {part.chargedDays} day(s)</span>
                            <span>{part.amountMinor === part.monthlyRentMinor ? 'Full monthly rate applied' : 'Saved amount from previously issued bill'}</span>
                          </div>
                          <strong>{formatTaka(part.amountMinor)}</strong>
                        </div>
                      ))}
                    </div>
                  </details>
                </article>
              ))}
            </div>
          )}
        </section>
          )}
        </div>
      </div>

      {isRateDialogOpen && (
        <div className="modal-overlay" role="presentation">
          <section
            className="property-modal rent-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rent-rate-dialog-title"
          >
            <div className="property-modal-heading">
              <div>
                <p className="eyebrow">Rent settings</p>
                <h2 id="rent-rate-dialog-title">Set room rent rate</h2>
              </div>
              <button
                className="icon-button"
                type="button"
                onClick={closeRateDialog}
                disabled={isSavingRate}
                aria-label="Close rent rate form"
              >
                <X size={19} aria-hidden="true" />
              </button>
            </div>

            <p className="property-id-note">
              Each rate is preserved by its effective date. Adding a new rate does not rewrite previously issued bills.
            </p>

            <form className="property-form" onSubmit={handleRateSubmit}>
              <div className="property-form-field">
                <label htmlFor="rent-rate-room">Room <span>*</span></label>
                <select
                  id="rent-rate-room"
                  value={rateForm.roomId}
                  onChange={(event) => updateRateField('roomId', event.target.value)}
                  required
                  disabled={isSavingRate || selectableTenantRooms.length === 0}
                >
                  <option value="">Select a room</option>
                  {[...selectableTenantRooms]
                    .map((room) => {
                      const currentTenants = tenantAssignments.filter((assignment) =>
                        assignment.roomId === room.id &&
                        assignment.status === 'current' &&
                        assignment.moveOutDate === null &&
                        activeTenantIds.has(assignment.tenantId),
                      )
                      const tenantName = currentTenants.length === 1
                        ? currentTenants[0].tenantName
                        : currentTenants.length > 1
                          ? 'Multiple tenants — review'
                          : 'Vacant'
                      const propertyName = propertyById.get(room.propertyId)?.name ?? 'Property unavailable'
                      return {
                        room,
                        tenantName,
                        label: `${tenantName} - Room ${room.roomNumber} - ${propertyName}`,
                      }
                    })
                    .sort((a, b) => {
                      const aVacant = a.tenantName === 'Vacant'
                      const bVacant = b.tenantName === 'Vacant'
                      if (aVacant !== bVacant) return aVacant ? 1 : -1
                      const aBangla = /[\u0980-\u09FF]/.test(a.tenantName)
                      const bBangla = /[\u0980-\u09FF]/.test(b.tenantName)
                      if (aBangla !== bBangla) return aBangla ? 1 : -1
                      return a.tenantName.localeCompare(b.tenantName, aBangla ? 'bn' : 'en', { sensitivity: 'base', numeric: true })
                    })
                    .map(({ room, label }) => (
                      <option value={room.id} key={room.id}>{label}</option>
                    ))}
                </select>
                {selectableTenantRooms.length === 0 && (
                  <small className="field-hint">Only rooms currently assigned to an active tenant can be selected for a rent rate.</small>
                )}
              </div>

              <div className="room-form-row">
                <div className="property-form-field">
                  <label htmlFor="rent-rate-effective-date">Effective from <span>*</span></label>
                  <input
                    id="rent-rate-effective-date"
                    type="date"
                    value={rateForm.effectiveFrom}
                    onChange={(event) => updateRateField('effectiveFrom', event.target.value)}
                    required
                    disabled={isSavingRate}
                  />
                </div>
                <div className="property-form-field">
                  <label htmlFor="rent-rate-monthly-amount">Monthly rent (BDT) <span>*</span></label>
                  <input
                    id="rent-rate-monthly-amount"
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    step="0.01"
                    placeholder="8500.00"
                    value={rateForm.monthlyRent}
                    onChange={(event) => updateRateField('monthlyRent', event.target.value)}
                    required
                    disabled={isSavingRate}
                  />
                </div>
              </div>
              <p className="field-hint rent-currency-hint">Enter the amount in taka. The database stores integer poisha (100 poisha = ৳1).</p>

              {ratePreview && (
                <section className="rent-rate-preview" aria-live="polite" aria-label="Rent rate preview">
                  <div className="rent-rate-preview-heading">
                    <strong>Review before saving</strong>
                    <span>Effective {formatDate(rateForm.effectiveFrom)}</span>
                  </div>
                  {ratePreview.duplicateRate ? (
                    <p className="rent-rate-preview-warning">A rate already exists for this room and effective date. Delete it first if it is unused, or choose a different date.</p>
                  ) : ratePreview.previousRate ? (
                    <div className="rent-rate-preview-grid">
                      <div>
                        <small>Previous monthly rent</small>
                        <strong>{formatTaka(ratePreview.previousRate.monthlyRentMinor)}</strong>
                      </div>
                      <div>
                        <small>{ratePreview.differenceMinor === 0 ? 'Change' : ratePreview.differenceMinor > 0 ? 'Monthly increase' : 'Monthly decrease'}</small>
                        <strong className={ratePreview.differenceMinor === 0 ? '' : ratePreview.differenceMinor > 0 ? 'is-increase' : 'is-decrease'}>
                          {ratePreview.differenceMinor === 0
                            ? 'No change'
                            : `${ratePreview.differenceMinor > 0 ? '+' : '−'}${formatTaka(Math.abs(ratePreview.differenceMinor))}`}
                        </strong>
                      </div>
                      <div>
                        <small>New monthly rent</small>
                        <strong>{formatTaka(ratePreview.proposedRentMinor)}</strong>
                      </div>
                    </div>
                  ) : (
                    <div className="rent-rate-preview-grid is-initial">
                      <div>
                        <small>Initial monthly rent</small>
                        <strong>{formatTaka(ratePreview.proposedRentMinor)}</strong>
                      </div>
                    </div>
                  )}
                  <p className="rent-rate-preview-note">This rate-history entry is informational. It does not create a debit or change the Room Ledger balance. Only an issued rent bill creates a charge.</p>
                </section>
              )}

              <div className="property-form-field">
                <label htmlFor="rent-rate-notes">Notes</label>
                <textarea
                  id="rent-rate-notes"
                  value={rateForm.notes}
                  onChange={(event) => updateRateField('notes', event.target.value)}
                  placeholder="Optional reason or reference for this rate"
                  maxLength={1000}
                  disabled={isSavingRate}
                />
              </div>

              {rateFormError && <p className="rent-form-error" role="alert">{rateFormError}</p>}

              <div className="property-form-actions">
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={closeRateDialog}
                  disabled={isSavingRate}
                >
                  Cancel
                </button>
                <button
                  className="button button-primary"
                  type="submit"
                  disabled={isSavingRate || selectableTenantRooms.length === 0 || Boolean(ratePreview?.duplicateRate)}
                >
                  {isSavingRate && <LoaderCircle className="rent-spin" size={16} aria-hidden="true" />}
                  {isSavingRate ? 'Saving rate…' : 'Confirm & save rate'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {isGenerationConfirmOpen && (
        <div className="modal-overlay" role="presentation">
          <section
            className="property-modal rent-modal rent-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rent-generation-dialog-title"
          >
            <div className="property-modal-heading">
              <div>
                <p className="eyebrow">Bill generation</p>
                <h2 id="rent-generation-dialog-title">Generate {formatBillingMonth(billingMonth)} bills?</h2>
              </div>
              <button
                className="icon-button"
                type="button"
                onClick={() => {
                  setIsGenerationConfirmOpen(false)
                }}
                disabled={isGenerating}
                aria-label="Close confirmation"
              >
                <X size={19} aria-hidden="true" />
              </button>
            </div>

            <p className="rent-confirm-copy">
              Each assignment that overlaps {formatBillingMonth(billingMonth)} will receive one full monthly rent charge. Occupancy days and the number of days in the calendar month do not reduce the rent. The latest rent rate effective during that assignment's occupancy in the selected month will be used. Existing issued bills will not be overwritten, and a repeat run will not create duplicates.
            </p>

            <div className="property-form-actions">
              <button
                className="button button-secondary"
                type="button"
                onClick={() => {
                  setIsGenerationConfirmOpen(false)
                }}
                disabled={isGenerating}
              >
                Cancel
              </button>
              <button
                className="button button-primary"
                type="button"
                onClick={() => void handleGenerateBills()}
                disabled={isGenerating || !billingMonth}
              >
                {isGenerating && <LoaderCircle className="rent-spin" size={16} aria-hidden="true" />}
                {isGenerating ? 'Generating…' : 'Confirm generation'}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  )
}
