// Match legacy mixed-case addresses without rewriting stored documents.
const emailKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const caseInsensitive = { locale: 'en', strength: 2 };

function validUpi(value) {
    return typeof value === 'string' && value.length <= 100 &&
        /^[\w.-]{2,256}@[\w.-]{2,64}$/.test(value);
}

module.exports = { emailKey, caseInsensitive, validUpi };
