export const defaultCurrency = 'RUB';

export const currencies = [
  {code:'RUB', name:'Российский рубль', symbol:'₽'},
  {code:'EUR', name:'Евро', symbol:'€'},
  {code:'USD', name:'Доллар США', symbol:'$'},
  {code:'AMD', name:'Армянский драм', symbol:'AMD'},
  {code:'AZN', name:'Азербайджанский манат', symbol:'AZN'},
  {code:'BYN', name:'Белорусский рубль', symbol:'BYN'},
  {code:'KZT', name:'Казахстанский тенге', symbol:'₸'},
  {code:'KGS', name:'Кыргызский сом', symbol:'KGS'},
  {code:'MDL', name:'Молдавский лей', symbol:'MDL'},
  {code:'TJS', name:'Таджикский сомони', symbol:'TJS'},
  {code:'TMT', name:'Туркменский манат', symbol:'TMT'},
  {code:'UZS', name:'Узбекский сум', symbol:'UZS'},
];

export const currencySymbol = code => currencies.find(currency => currency.code === code)?.symbol ?? code;
