const { emailKey, caseInsensitive } = require('../utils/identity');
const User = require('../model/user');

const userDao = {
    // Group invitations and historical splits survive account deletion.
    // Only unambiguous, currently registered accounts can take on new shares.
    expenseMembers: async (emails) => {
        const keys = [...new Set(emails.map(emailKey).filter(Boolean))];
        const users = await User.find({ email: { $in: keys } }, 'email')
            .collation(caseInsensitive).lean();
        const counts = new Map();
        for (const user of users) {
            const key = emailKey(user.email);
            counts.set(key, (counts.get(key) || 0) + 1);
        }
        return keys.filter(key => counts.get(key) === 1);
    },

    findByEmail: async (email) => {
        const key = emailKey(email);
        if (!key) return null;
        const matches = await User.find({ email: key }).collation(caseInsensitive).limit(2);
        // Never silently select a different account if legacy records collide.
        if (matches.length > 1) throw new Error('Ambiguous account email');
        return emailKey(matches[0]?.email) === key ? matches[0] : null;
    },

    create: async (userData) => {
        const newUser = new User({ ...userData, email: emailKey(userData.email) });
        try {
            return await newUser.save();
        } catch (error) {
            if (error.code === 11000) {
                const err =  new Error()
                err.code = 'USER_EXIST';
                throw err;
            } else {
                console.log(error);
                const err = new Error('Something went wrong while communicating with DB');
                err.code = 'INTERNAL_SERVER_ERROR';
                throw err;
            }
        }
    }
};

module.exports = userDao;