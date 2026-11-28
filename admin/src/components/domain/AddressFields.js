'use client';

import { useApi } from '@/hooks/useApi';
import { Input, Select } from '@/components/ui/Field';

// Philippine address: Province → City/Municipality → Barangay (PSGC lists from
// /api/places), then Street and Block & Lot (optional, typed). Works on a form from
// useForm whose values hold provinceCode, cityCode, barangayCode, street, blockLot.

export const ADDRESS_FIELDS = ['provinceCode', 'cityCode', 'barangayCode', 'street', 'blockLot'];

export const addressValuesFromUser = (user) => ({
  provinceCode: user?.addressParts?.provinceCode ?? '',
  cityCode: user?.addressParts?.cityCode ?? '',
  barangayCode: user?.addressParts?.barangayCode ?? '',
  street: user?.addressParts?.street ?? '',
  blockLot: user?.addressParts?.blockLot ?? '',
});

export function validateAddress(v, { required = true } = {}) {
  if (!required && !v.provinceCode) return {};
  return {
    provinceCode: v.provinceCode ? null : 'Choose the province',
    cityCode: v.cityCode ? null : 'Choose the city or municipality',
    barangayCode: v.barangayCode ? null : 'Choose the barangay',
  };
}

const toOptions = (data) => (data?.items ?? []).map((i) => ({ value: i.code, label: i.type === 'municipality' ? `${i.name} (municipality)` : i.name }));

export function AddressFields({ form, required = true, legacyAddress }) {
  const { provinceCode, cityCode } = form.values;
  const provinces = useApi('/places/provinces');
  const cities = useApi(provinceCode ? `/places/provinces/${provinceCode}/cities` : null);
  const barangays = useApi(cityCode ? `/places/cities/${cityCode}/barangays` : null);

  const choose = (name, clears) => (e) => {
    const value = e.target.value;
    form.setValues((v) => ({ ...v, [name]: value, ...Object.fromEntries(clears.map((k) => [k, ''])) }));
    form.setErrors((err) => ({ ...err, [name]: undefined, ...Object.fromEntries(clears.map((k) => [k, undefined])) }));
  };

  return (
    <>
      {legacyAddress && !provinceCode && (
        <p className="text-sm text-muted sm:col-span-2">
          Current address (typed before dropdowns): <span className="text-ink">{legacyAddress}</span>. Choose the province, city and barangay to replace it.
        </p>
      )}
      <Select label="Province" required={required} placeholder={provinces.loading ? 'Loading…' : 'Choose province'} options={toOptions(provinces.data)} {...form.bind('provinceCode')} onChange={choose('provinceCode', ['cityCode', 'barangayCode'])} />
      <Select
        label="City / Municipality"
        required={required}
        disabled={!provinceCode}
        placeholder={!provinceCode ? 'Choose a province first' : cities.loading ? 'Loading…' : 'Choose city or municipality'}
        options={toOptions(cities.data)}
        {...form.bind('cityCode')}
        onChange={choose('cityCode', ['barangayCode'])}
      />
      <Select
        label="Barangay"
        required={required}
        disabled={!cityCode}
        placeholder={!cityCode ? 'Choose a city first' : barangays.loading ? 'Loading…' : 'Choose barangay'}
        options={toOptions(barangays.data)}
        {...form.bind('barangayCode')}
        onChange={choose('barangayCode', [])}
      />
      <Input label="Street" hint="Optional" maxLength={120} placeholder="e.g. A.C. Cortes Ave." {...form.bind('street')} />
      <Input label="Block & Lot" hint="Optional" maxLength={60} placeholder="e.g. Blk 3 Lot 5" {...form.bind('blockLot')} className="sm:col-span-2" />
    </>
  );
}
