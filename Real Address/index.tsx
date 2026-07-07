import {
  Script,
  Navigation,
  NavigationStack,
  List,
  VStack,
  HStack,
  Text,
  Button,
  Picker,
  Section,
  useState,
  fetch,
  Map,
  Marker,
} from "scripting"

// ── Types ──
interface AddressData {
  name: string
  firstName: string
  lastName: string
  gender: string
  email: string
  username: string
  phone: string
  phoneClean: string
  address: string
  addressLine1: string
  street: string
  city: string
  region: string
  postcode: string
  countryCode: string
  lat: number
  lng: number
  locationPrecision: string
  quality: {
    source: string
    precision: string
    isDeliverable: boolean
    note: string
  }
  timezone: string
  mapUrl: string
  addressSource: string
  country: string
  lang: string
}

interface SavedItem {
  id: number
  note: string
  name: string
  gender: string
  email: string
  phone: string
  address: string
  time: string
}

// ── Countries ──
const COUNTRIES: { code: string; name: string }[] = [
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "MX", name: "Mexico" },
  { code: "UK", name: "United Kingdom" },
  { code: "DE", name: "Germany" },
  { code: "FR", name: "France" },
  { code: "IT", name: "Italy" },
  { code: "ES", name: "Spain" },
  { code: "NL", name: "Netherlands" },
  { code: "SE", name: "Sweden" },
  { code: "NO", name: "Norway" },
  { code: "DK", name: "Denmark" },
  { code: "FI", name: "Finland" },
  { code: "CH", name: "Switzerland" },
  { code: "AT", name: "Austria" },
  { code: "BE", name: "Belgium" },
  { code: "PT", name: "Portugal" },
  { code: "GR", name: "Greece" },
  { code: "PL", name: "Poland" },
  { code: "RU", name: "Russia" },
  { code: "TR", name: "Türkiye" },
  { code: "CN", name: "China" },
  { code: "JP", name: "Japan" },
  { code: "KR", name: "South Korea" },
  { code: "IN", name: "India" },
  { code: "TH", name: "Thailand" },
  { code: "VN", name: "Vietnam" },
  { code: "MY", name: "Malaysia" },
  { code: "SG", name: "Singapore" },
  { code: "PH", name: "Philippines" },
  { code: "ID", name: "Indonesia" },
  { code: "PK", name: "Pakistan" },
  { code: "BD", name: "Bangladesh" },
  { code: "IR", name: "Iran" },
  { code: "IL", name: "Israel" },
  { code: "AE", name: "United Arab Emirates" },
  { code: "SA", name: "Saudi Arabia" },
  { code: "TW", name: "Taiwan" },
  { code: "HK", name: "Hong Kong" },
  { code: "BR", name: "Brazil" },
  { code: "AR", name: "Argentina" },
  { code: "CL", name: "Chile" },
  { code: "PE", name: "Peru" },
  { code: "CO", name: "Colombia" },
  { code: "VE", name: "Venezuela" },
  { code: "UY", name: "Uruguay" },
  { code: "EC", name: "Ecuador" },
  { code: "ZA", name: "South Africa" },
  { code: "EG", name: "Egypt" },
  { code: "NG", name: "Nigeria" },
  { code: "ET", name: "Ethiopia" },
  { code: "KE", name: "Kenya" },
  { code: "GH", name: "Ghana" },
  { code: "MA", name: "Morocco" },
  { code: "TN", name: "Tunisia" },
  { code: "DZ", name: "Algeria" },
  { code: "AU", name: "Australia" },
  { code: "NZ", name: "New Zealand" },
]

const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "zh-CN", name: "简体中文" },
  { code: "zh-TW", name: "繁體中文" },
]

const API_BASE = "https://realaddress.remit.ee/"

// ── Helpers ──
function parseAddressFromHTML(html: string): AddressData | null {
  const match = html.match(
    /<script\s+id="appData"\s+type="application\/json">([\s\S]*?)<\/script>/
  )
  if (!match) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

async function fetchAddress(
  country: string,
  lang: string
): Promise<AddressData | null> {
  try {
    const url = `${API_BASE}?country=${encodeURIComponent(country)}&lang=${encodeURIComponent(lang)}`
    const resp = await fetch(url)
    const html = await resp.text()
    return parseAddressFromHTML(html)
  } catch {
    return null
  }
}

// ── Storage helpers ──
const STORAGE_KEY = "saved_addresses"

function loadSaved(): SavedItem[] {
  try {
    const raw = Storage.get<string>(STORAGE_KEY)
    if (!raw) return []
    return JSON.parse(raw)
  } catch {
    return []
  }
}

function saveItem(item: SavedItem): void {
  const list = loadSaved()
  list.unshift(item)
  Storage.set(STORAGE_KEY, JSON.stringify(list))
}

function deleteItem(index: number): void {
  const list = loadSaved()
  list.splice(index, 1)
  Storage.set(STORAGE_KEY, JSON.stringify(list))
}

function clearAllStorage(): void {
  Storage.remove(STORAGE_KEY)
}

// ── Field labels ──
interface FieldDef {
  key: keyof AddressData
  label: string
}

function getFieldDefs(lang: string): FieldDef[] {
  if (lang === "zh-CN") {
    return [
      { key: "name", label: "姓名" },
      { key: "gender", label: "性别" },
      { key: "email", label: "邮箱" },
      { key: "phone", label: "电话" },
      { key: "address", label: "地址" },
      { key: "city", label: "城市" },
      { key: "region", label: "地区" },
      { key: "postcode", label: "邮编" },
      { key: "countryCode", label: "国家代码" },
      { key: "timezone", label: "时区" },
      { key: "lat", label: "纬度" },
      { key: "lng", label: "经度" },
    ]
  } else if (lang === "zh-TW") {
    return [
      { key: "name", label: "姓名" },
      { key: "gender", label: "性別" },
      { key: "email", label: "電子郵件" },
      { key: "phone", label: "電話" },
      { key: "address", label: "地址" },
      { key: "city", label: "城市" },
      { key: "region", label: "地區" },
      { key: "postcode", label: "郵遞區號" },
      { key: "countryCode", label: "國家代碼" },
      { key: "timezone", label: "時區" },
      { key: "lat", label: "緯度" },
      { key: "lng", label: "經度" },
    ]
  }
  return [
    { key: "name", label: "Name" },
    { key: "gender", label: "Gender" },
    { key: "email", label: "Email" },
    { key: "phone", label: "Phone" },
    { key: "address", label: "Address" },
    { key: "city", label: "City" },
    { key: "region", label: "Region" },
    { key: "postcode", label: "Postcode" },
    { key: "countryCode", label: "Country Code" },
    { key: "timezone", label: "Timezone" },
    { key: "lat", label: "Latitude" },
    { key: "lng", label: "Longitude" },
  ]
}

// ── Main View ──
function View() {
  const dismiss = Navigation.useDismiss()
  const [country, setCountry] = useState("US")
  const [lang, setLang] = useState("en")
  const [data, setData] = useState<AddressData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<SavedItem[]>(loadSaved)
  const [initialLoaded, setInitialLoaded] = useState(false)

  const fieldDefs = getFieldDefs(lang)

  async function loadAddress() {
    setLoading(true)
    setError(null)
    const result = await fetchAddress(country, lang)
    if (result) {
      setData(result)
    } else {
      setError("Failed to load address. Please try again.")
    }
    setLoading(false)
  }

  function handleCopy(text: string) {
    Pasteboard.setString(text)
  }

  function handleSave() {
    if (!data) return
    const item: SavedItem = {
      id: Date.now(),
      note: "",
      name: data.name,
      gender: data.gender,
      email: data.email,
      phone: data.phoneClean,
      address: data.address,
      time: new Date().toLocaleString(),
    }
    saveItem(item)
    setSaved(loadSaved())
  }

  function handleDelete(index: number) {
    deleteItem(index)
    setSaved(loadSaved())
  }

  function handleClearAll() {
    clearAllStorage()
    setSaved([])
  }

  function copyAllFields() {
    if (!data) return
    const lines = fieldDefs
      .map((f) => `${f.label}: ${String(data[f.key] ?? "")}`)
      .join("\n")
    Pasteboard.setString(lines)
  }

  // Auto-load on first render
  if (!initialLoaded) {
    setInitialLoaded(true)
    loadAddress()
  }

  return (
    <NavigationStack>
      <List
        navigationTitle="Real Address"
        navigationBarTitleDisplayMode="inline"
        toolbar={{
          cancellationAction: (
            <Button title="Close" action={dismiss} />
          ),
        }}
      >
        {/* Country Picker */}
        <Section title="Country">
          <Picker
            title="Select Country"
            value={country}
            onChanged={(val: string) => {
              setCountry(val)
              loadAddress()
            }}
          >
            {COUNTRIES.map((c) => (
              <Text key={c.code} tag={c.code}>{c.name}</Text>
            ))}
          </Picker>
        </Section>

        {/* Language Picker */}
        <Section title="Language">
          <Picker
            title="Select Language"
            value={lang}
            onChanged={(val: string) => {
              setLang(val)
              loadAddress()
            }}
          >
            {LANGUAGES.map((l) => (
              <Text key={l.code} tag={l.code}>{l.name}</Text>
            ))}
          </Picker>
        </Section>

        {/* Refresh Button */}
        <Section>
          <Button
            title={loading ? "Loading..." : "Get Another"}
            action={loadAddress}
          />
        </Section>

        {/* Error */}
        {error ? (
          <Section title="Error">
            <Text>{error}</Text>
          </Section>
        ) : null}

        {/* Address Data */}
        {data ? (
          <>
            <Section title="Generated Information">
              <Text>Tap a field to copy it</Text>
              {fieldDefs.map((field) => (
                <HStack key={field.key}>
                  <Text>{field.label}</Text>
                  <Button
                    title={String(data[field.key] ?? "")}
                    action={() =>
                      handleCopy(String(data[field.key] ?? ""))
                    }
                  />
                </HStack>
              ))}
              <HStack spacing={12}>
                <Button title="Copy All" action={copyAllFields} />
                <Button title="Save" action={handleSave} />
              </HStack>
            </Section>

            {/* Map */}
            <Section title="Location Map">
              <Map
                frame={{ height: 220 }}
                initialCameraPosition={MapCameraPosition.region({
                  center: { latitude: data.lat, longitude: data.lng },
                  span: { latitudeDelta: 0.05, longitudeDelta: 0.05 },
                })}
                mapStyle={{ style: "standard", showsTraffic: false }}
              >
                <Marker
                  title={data.name}
                  coordinate={{ latitude: data.lat, longitude: data.lng }}
                  tint="systemRed"
                />
              </Map>
            </Section>
          </>
        ) : loading ? (
          <Section title="Generated Information">
            <Text>Loading...</Text>
          </Section>
        ) : null}

        {/* Saved Addresses */}
        <Section title={`Saved (${saved.length})`}>
          {saved.length === 0 ? (
            <Text>No saved addresses</Text>
          ) : (
            <VStack spacing={8}>
              {saved.map((item, index) => (
                <VStack key={item.id} spacing={4}>
                  <Text>{item.name}</Text>
                  <Text>{item.address}</Text>
                  <Text>{item.time}</Text>
                  <HStack spacing={8}>
                    <Button
                      title="Copy"
                      action={() => handleCopy(item.address)}
                    />
                    <Button
                      title="Delete"
                      action={() => handleDelete(index)}
                    />
                  </HStack>
                </VStack>
              ))}
              <Button title="Clear All" action={handleClearAll} />
            </VStack>
          )}
        </Section>
      </List>
    </NavigationStack>
  )
}

async function run() {
  await Navigation.present(<View />)
  Script.exit()
}

run()