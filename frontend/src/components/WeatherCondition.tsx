import { Cloud, CloudFog, CloudLightning, CloudRain, CloudSnow, Moon, Sun, Wind } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { WeatherCategory } from '@/lib/lockWeather'

const glyphs = {
  cloudy: Cloud,
  fog: CloudFog,
  dust: Wind,
  rain: CloudRain,
  snow: CloudSnow,
  storm: CloudLightning,
  unknown: Cloud,
}

export function WeatherGlyph({ category, isDay, className }: {
  category: WeatherCategory | 'dust'
  isDay: boolean
  className: string
}): React.JSX.Element {
  const Glyph = category === 'clear' ? (isDay ? Sun : Moon) : glyphs[category]
  return <Glyph aria-hidden className={className} />
}

export function WeatherCondition({ category, location }: {
  category: WeatherCategory | 'dust'
  location: string
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <>
      {t(`lockScreen.weather.${category}`)}
      {location && <> · <bdi>{location}</bdi></>}
    </>
  )
}
